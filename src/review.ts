import {createHash} from 'node:crypto';
import {commandArguments, Dialect, duckdbProject, Launcher, ProjectTarget} from './launch';
import {inspectEmission} from './metadata';
import {Cancellation, checkArtifacts, emission, execute, exits, Failed, parsePreview, report, run, sameDialect, Stopped} from './preview';
import {isRecord, shown} from './values';

// source is an absolute path in file mode and a module in project mode.
type Input = {root?: undefined; source: string; dialect: Dialect} | {root: string; source: string; dialect: Dialect};
type Change = Input & {kind: 'change'; name: string};
type Checks = {kind: 'check'; name: string | null} & (
  {root?: undefined; source: string; dialect: Dialect} | (ProjectTarget & {source: string}));
type Request = ProjectTarget & {kind: 'request'; input: string; module: string; model: string};
type Advice = ProjectTarget & {kind: 'advice'; module: string; owner: 'query' | 'table'; name: string};
export type Review = Change | Checks | Request | Advice;
export type ReviewItem = {label: string; text: string; sql: boolean; summary?: string};
export type ReviewResult = {status: 'ready'; items: ReviewItem[]} | Stopped | {status: 'refused'; message: string};
const failure = (message: string): Failed => ({status: 'failed', message});
const invalid = failure('The compiler response does not match this review. No SQL was opened.');
const document = (label: string, text: string): ReviewResult => ({status: 'ready', items: [{label, text, sql: false}]});

export function reviewArguments(review: Review): string[] {
  const output = [`--dialect=${review.dialect}`, '--format=json'];
  if (review.kind === 'change' || review.kind === 'check') {
    const input = review.root === undefined ? [review.source] : [`--project=${review.root}`, `--module=${review.source}`];
    if (review.kind === 'change') return ['emit-change', ...input, `--name=${review.name}`, ...output];
    if (review.root !== undefined) input.push(`--emission-contract=${review.contract}`);
    if (review.name !== null) input.push(`--name=${review.name}`);
    return ['emit-sql', ...input, '--kind=check', ...output];
  }
  const selector = review.kind === 'request' ? ['--request=-'] :
    [`--module=${review.module}`, `--kind=${review.owner}`, `--name=${review.name}`, '--index-advice'];
  return ['emit-sql', `--project=${review.root}`, ...selector, `--emission-contract=${review.contract}`, ...output];
}

const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const statementKinds = ['create_table', 'add_column', 'rename_column', 'drop_table', 'insert', 'update', 'delete'];

function changeReport(value: Record<string, unknown>, exit: number | null, review: Change): ReviewResult {
  if (value.format !== 'pietto.change-sql.v1' || value.command !== 'emit-change' || value.catalog !== 'not_read' ||
    value.execution !== 'not_run' || value.dialect !== review.dialect || value.name !== review.name ||
    !Array.isArray(value.statements) || !Array.isArray(value.errors) || !Array.isArray(value.diagnostics) ||
    !Array.isArray(value.external_tables) || !value.external_tables.every(name => typeof name === 'string')) return invalid;
  const notices: string[] = [];
  for (const diagnostic of [...value.errors, ...value.diagnostics]) {
    if (!isRecord(diagnostic) || typeof diagnostic.message !== 'string') return invalid;
    notices.push(`${shown(diagnostic.code ?? diagnostic.kind)}  ${shown(diagnostic.message)}`);
  }
  if (value.ok === false && (exit === 1 || exit === 2) && !value.statements.length && !value.external_tables.length) {
    return {status: 'refused', message: notices.join('\n') || 'Pietto refused the change.'};
  }
  if (value.ok !== true || exit !== 0 || value.errors.length || value.path !== review.source || !value.statements.length) return invalid;
  const lines = [`Review change ${shown(review.name)}    ${review.dialect}    ${shown(review.source)}`,
    'SQL only. Nothing was executed. Catalog, namespace and temporary objects were not checked.',
    `External tables: ${shown(JSON.stringify(value.external_tables))}`, ...notices];
  for (const stmt of value.statements) {
    if (!isRecord(stmt) || typeof stmt.kind !== 'string' || !statementKinds.includes(stmt.kind) ||
        !positive(stmt.line) || !positive(stmt.column) || typeof stmt.sql !== 'string' || !stmt.sql.trim() ||
        stmt.binding !== 'unknown' || stmt.namespace !== 'not_checked' || stmt.temporary_objects !== 'not_checked' ||
        (stmt.columns !== 'file_declarations' && stmt.columns !== 'external_unverified')) return invalid;
    const predicate = stmt.kind === 'update' || stmt.kind === 'delete';
    const warning = predicate ? 'predicate_may_match_every_row' : stmt.kind === 'drop_table' ? 'removes_table_and_data' : undefined;
    if (stmt.review !== warning || (predicate && (stmt.comparison !== 'native' ||
      !positive(stmt.predicate_declaration_line) || !positive(stmt.predicate_declaration_column)))) return invalid;
    lines.push('', `${stmt.line}:${stmt.column}    ${stmt.kind}    columns: ${stmt.columns}`);
    if (warning) lines.push(`! ${warning}`);
    if (predicate) lines.push(`Native comparison. Predicate declaration at ${stmt.predicate_declaration_line}:${stmt.predicate_declaration_column}.`);
    lines.push(stmt.sql);
  }
  return document('change', lines.join('\n'));
}

export function parseReview(stdout: string, exit: number | null, review: Review): ReviewResult {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return failure('Pietto did not return a JSON review document.');
  }
  if (!isRecord(value)) return invalid;
  if (review.kind === 'change') return changeReport(value, exit, review);
  if (review.kind === 'check' && review.root === undefined && value.ok === false && (exit === 1 || exit === 2)) {
    const result = parsePreview(stdout, review.dialect, review.source);
    return result.status === 'refused' ? result : invalid;
  }
  if (review.kind === 'check' && exit === 0) {
    if (value.dialect !== review.dialect) return invalid;
    const rules = checkArtifacts(value, review.root === undefined ? 'file' : 'project', review.source, review.name);
    if (!rules) return invalid;
    return {status: 'ready', items: rules.map(rule => ({
      label: `${rule.kind === 'check' ? 'Violation count' : 'Violating rows'} · ${shown(rule.name)}`, text: rule.sql, sql: true,
    }))};
  }
  const doc = emission(value);
  if (!doc || exit !== exits[doc.status] || review.root === undefined) return invalid;
  if (doc.status !== 'VERIFIED') return document('refusal', report(`${review.kind} · ${review.dialect}`, doc.fields));
  if (review.kind === 'check' || !sameDialect(doc, review.dialect) || !isRecord(value.request) || !isRecord(value.request.owner)) return invalid;
  const owner = value.request.owner;
  if (review.kind === 'request') {
    const source = Array.isArray(value.request.sources) && value.request.sources.at(-1);
    if (owner.request !== '-' || !isRecord(owner.model) || owner.model.name !== review.model || owner.model.module !== review.module ||
        !isRecord(source) || source.request !== '-' || source.byte_count !== Buffer.byteLength(review.input) ||
        source.sha256 !== createHash('sha256').update(review.input).digest('hex')) return invalid;
  } else if (owner.module !== review.module || owner.kind !== review.owner || owner.name !== review.name || !isRecord(value.index_advice)) return invalid;
  const metadata = inspectEmission(value);
  if (!metadata) return invalid;
  const name = review.kind === 'request' ? review.model : review.name;
  const summary = `${shown(review.module)} · ${shown(name)}\n${metadata}`;
  return {status: 'ready', items: [{label: review.kind, text: String(value.sql), sql: true, summary}]};
}

export async function reviewSql(binary: string, launcher: Launcher, review: Review, token: Cancellation): Promise<ReviewResult> {
  const project = review.root !== undefined;
  if (review.kind === 'check' && !project && review.dialect === 'duckdb') return {status: 'refused', message: duckdbProject};
  if (review.kind === 'advice') {
    if (review.dialect !== 'postgres' && review.dialect !== 'mysql') return failure('Index advice requires PostgreSQL or MySQL.');
    // Development builds can share a version number with the installed release.
    const help = await run(binary, commandArguments(launcher, ['emit-sql', '--help']), 'emit-sql help', 256 * 1024, 30_000, token);
    if (help.status !== 'done') return help;
    if (help.exit !== 0 || !/(?:^|\s|\[)--index-advice(?:$|\s|\])/.test(help.stdout)) {
      return failure('This Pietto CLI does not offer --index-advice. Use Preview Project SQL to inspect its other metadata.');
    }
  }
  const ran = await run(binary, commandArguments(launcher, reviewArguments(review)), `${review.kind} preview`,
    (project ? 64 : 4) * 1024 * 1024, project ? 60_000 : 30_000, token, review.kind === 'request' ? review.input : undefined);
  return ran.status === 'done' ? parseReview(ran.stdout, ran.exit, review) : ran;
}

export async function migrationList(binary: string, launcher: Launcher, target: {file: string} | {root: string},
  since: string, token: Cancellation): Promise<ReviewResult> {
  if (!/^\d+\.\d+\.\d+$/.test(since)) return failure('Give a source release such as 0.2.8.');
  const item = 'root' in target ? `--project=${target.root}` : target.file;
  const result = await execute(binary, commandArguments(launcher, ['migrate', `--since=${since}`, '--list', item]),
    4 * 1024 * 1024, 60_000, token);
  if (result.status === 'timeout') return failure('pietto migrate --list timed out after 60 seconds.');
  if (result.status !== 'done') return result;
  const note = result.stderr.trim();
  if (result.error || (note && !/^pietto migrate: note: [^\r\n]+$/.test(note))) {
    return failure(`pietto migrate --list could not produce a complete report. ${note || result.error?.message}`);
  }
  return document('migration', [`Review changes since ${since}    ${shown(item)}`, note, '',
    result.stdout || 'Pietto reported no affected expressions.'].join('\n'));
}
