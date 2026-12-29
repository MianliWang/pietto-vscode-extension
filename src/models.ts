import {describeArguments, explainArguments, Launcher} from './launch';
import {Cancellation, run} from './preview';
import {isRecord, shown} from './values';
import {locate, Location} from './target';

// One line of the Pietto Models view under a project root: a relation, a column or a message.
export interface Node {
  readonly label: string;
  readonly description?: string;
  readonly children?: readonly Node[];
  readonly declaration?: {readonly path: string; readonly name: string; readonly location: Location};
}

export type ModelItem = {readonly root: string} | Node;

class Unreadable extends Error {}

const unreadable = (reason: string): never => { throw new Unreadable(reason); };
const quoted = (value: unknown) => JSON.stringify(value) ?? String(value);
const text = (value: unknown, what: string) => typeof value === 'string' ? shown(value) : unreadable(`${what} is not a string`);
const list = (value: unknown, what: string) => Array.isArray(value) ? value : unreadable(`${what} is not a list`);
const nullabilities: readonly unknown[] = ['non_null', 'nullable', 'unknown'];

// A column as `name: Type` with its nullability as Pietto writes it; an enum or a shape also
// names its declaring module, and a collection lists its element columns.
function column(value: unknown, element: boolean): Node {
  if (!isRecord(value) || !isRecord(value.type)) return unreadable('a column is not an object with a type');
  const {type} = value;
  const label = text(value.name, 'a column name');
  if (!nullabilities.includes(value.nullability)) return unreadable(`unknown nullability ${quoted(value.nullability)}`);
  const nullability = value.nullability as string;
  switch (type.kind) {
    case 'builtin':
      return {label: `${label}: ${text(type.name, 'a type name')}`, description: nullability};
    case 'type_alias':
    case 'unknown':
      return {label: `${label}: ${text(type.name, 'a type name')}`, description: `${nullability}, ${type.kind}`};
    case 'enum':
    case 'shape':
      return {label: `${label}: ${text(type.name, 'a type name')}`, description: `${nullability}, ${type.kind} from ${text(type.module, 'a type module')}`};
    case 'collection':
      if (element) return unreadable('a collection inside a collection');
      return {label: `${label}: collection`, description: nullability, children: list(type.element, 'a collection element').map(item => column(item, true))};
  }
  return unreadable(`unknown type kind ${quoted(type.kind)}`);
}

function relation(value: unknown): Node {
  if (!isRecord(value)) return unreadable('a relation is not an object');
  if (value.kind !== 'table' && value.kind !== 'query') return unreadable(`unknown relation kind ${quoted(value.kind)}`);
  return {label: `${value.kind} ${text(value.name, 'a relation name')}`, description: text(value.module, 'a relation module'),
    children: list(value.columns, 'the columns of a relation').map(item => column(item, false))};
}

const counted = (count: number) => `${count} diagnostic${count === 1 ? '' : 's'}, see Problems.`;

const object = (value: unknown, what: string) => isRecord(value) ? value : unreadable(`${what} is not an object`);
const names = (value: unknown) => list(value, 'names').map(name => text(name, 'a name'));

function keyOf(value: unknown): string {
  const key = object(value, 'key');
  return `${key.name === null ? '' : text(key.name, 'key name')}(${names(key.fields).join(', ')})`;
}

function relationOf(value: unknown): string {
  const owner = object(value, 'relation');
  return `${text(owner.name, 'relation name')} in ${text(owner.module, 'relation module')}`;
}

function typed(value: Record<string, unknown>): string {
  const type = value.type === null ? '?' : text(value.type, 'type');
  if (value.nullable === null) return `${type} (nullability unknown)`;
  if (typeof value.nullable !== 'boolean') return unreadable('invalid nullability');
  return value.nullable ? `${type} | None` : type;
}

function declarationOf(value: Record<string, unknown>, module: string, name: string): Node['declaration'] {
  // Logical names of dependencies are useful in the tree but are not filenames.
  if (module.startsWith('package:')) return undefined;
  const at = locate(value.location, {prefix: '', home: null});
  if (!at || at.path !== module || !module.endsWith('.pietto') || at.location.endLine !== at.location.line ||
      at.location.endColumn !== at.location.column + Array.from(name).length) return unreadable('invalid declaration location');
  return {path: module, name, location: at.location};
}

function memberNode(value: unknown, module: string): Node {
  const member = object(value, 'model member');
  const name = text(member.name, 'member name');
  const declaration = declarationOf(member, module, name);
  if (member.kind === 'path') {
    const direction = (count: unknown, proof: unknown) => {
      if (count === 'many' && proof === null) return 'many';
      if (count === 'one') return `at most one by ${keyOf(proof)}`;
      return unreadable('invalid path cardinality');
    };
    return {label: `path ${name}`, description: `${direction(member.cardinality, member.proof)} → ${relationOf(member.target)}`,
      declaration, children: [{label: `Reverse: ${direction(member.reverse, member.reverse_proof)}`}]};
  }
  if (member.kind !== 'measure' && member.kind !== 'dimension') return unreadable('unknown model member');
  const children: Node[] = [{label: text(member.expression, 'member expression')}];
  if (member.kind === 'measure') {
    if (member.grain === null) {
      children.push({label: 'Multiple grains'});
    } else {
      const grain = object(member.grain, 'grain');
      children.push({label: `Grain: ${relationOf(grain.relation)}`, description: grain.key === null ? 'no strict key' : keyOf(grain.key)});
    }
    for (const item of list(member.references, 'references')) {
      const ref = object(item, 'member reference');
      children.push({label: `Reads ${[...names(ref.path), text(ref.name, 'member name')].join('.')}`,
        description: `${text(ref.model, 'model name')} in ${text(ref.module, 'model module')}`});
    }
  }
  return {label: `${member.kind} ${name}: ${typed(member)}`, declaration, children};
}

function modelNode(value: unknown): Node {
  const model = object(value, 'model');
  const module = text(model.module, 'model module');
  const name = text(model.name, 'model name');
  const children = list(model.members, 'members').map(member => memberNode(member, module));
  const keys = list(model.keys, 'keys').map(entry => {
    const key = object(entry, 'key');
    if (typeof key.strict !== 'boolean') return unreadable('invalid key strictness');
    return {label: keyOf(key), description: key.strict ? 'strict' : 'nullable'};
  });
  if (keys.length) children.push({label: 'Keys', children: keys});
  if (model.fields !== null) children.push({label: 'Fields', children: list(model.fields, 'fields').map(item => {
    const field = object(item, 'field');
    return {label: `${text(field.name, 'field name')}: ${typed(field)}`};
  })});
  return {label: `model ${name}`, description: `${module} · ${relationOf(model.relation)}`,
    declaration: declarationOf(model, module, name), children};
}

export function parseCatalog(stdout: string, exit: number | null): Node[] {
  try {
    const doc = object(JSON.parse(stdout), 'catalog');
    if (doc.format !== 'pietto.catalog.v1') return unreadable('unknown catalog format');
    const diagnostics = list(doc.diagnostics, 'diagnostics');
    const errors = list(doc.cli_errors, 'cli_errors');
    if (doc.status === 'error' && (exit === 1 || exit === 2)) {
      const why = errors.map(error => text(object(error, 'CLI error').message, 'error message'));
      return [{label: `Model catalog unavailable. ${why.join(' ') || counted(diagnostics.length)}`}];
    }
    if (doc.status !== 'ok' || exit !== 0 || errors.length) return unreadable('inconsistent catalog status');
    return list(doc.models, 'models').map(modelNode);
  } catch (error) {
    if (!(error instanceof Unreadable || error instanceof SyntaxError)) throw error;
    return [{label: `Cannot read the Pietto catalog. ${error instanceof Unreadable ? shown(error.message) : 'Invalid JSON.'}`}];
  }
}

// Select by document format. Current servers return relation columns for schema 2 and 4. The
// exit code must be the one `ok` documents (0, else 1 or 2); fields it does not read are
// ignored. Anything else it cannot read replaces the whole root, never part of it.
function relations(value: unknown, exit: number | null): Node[] {
  if (!isRecord(value)) return unreadable('the output is not a JSON object');
  const {format, ok} = value;
  if (format !== 'pietto.project-relation-columns.v1' && format !== 'pietto.project-explain.v1') return unreadable(`unknown format ${quoted(format)}`);
  if (typeof ok !== 'boolean' || (ok ? exit !== 0 : exit !== 1 && exit !== 2)) return unreadable(`exit code ${exit} with ok ${quoted(ok)}`);
  const diagnostics = list(value.diagnostics, 'diagnostics');
  if (format === 'pietto.project-explain.v1') {
    // Its failures are configuration and root errors, each a diagnostic with the error kind as code.
    if (ok) return [{label: 'This Pietto returned a project explanation without relation columns. Schema 4 columns need Pietto 0.2.5 or later.'}];
    if (!diagnostics.length) return unreadable('ok false without a diagnostic');
    return diagnostics.map(item => isRecord(item) ? {label: `project error: ${text(item.code, 'an error code')}: ${text(item.message, 'an error message')}`} : unreadable('a diagnostic is not an object'));
  }
  const errors = list(value.cli_errors, 'cli_errors').map(item => isRecord(item)
    ? {label: `project error: ${text(item.kind, 'a CLI error kind')}: ${text(item.message, 'a CLI error message')}`} : unreadable('a CLI error is not an object'));
  if (ok) {
    if (errors.length) return unreadable('CLI errors with ok true');
    const found = list(value.relations, 'relations').map(relation);
    return found.length ? found : [{label: 'The project has no tables or queries.'}];
  }
  if (value.relations !== null) return unreadable('relations with ok false');
  if (!errors.length && !diagnostics.length) return unreadable('ok false without a diagnostic or CLI error');
  if (exit === 1) return [{label: `The project check did not pass: ${counted(diagnostics.length)}`}, ...errors];
  return [...errors, ...diagnostics.length ? [{label: counted(diagnostics.length)}] : []];
}

export function parseColumns(stdout: string, exit: number | null): Node[] {
  try {
    return relations(JSON.parse(stdout), exit);
  } catch (error) {
    const reason = error instanceof Unreadable ? error.message : error instanceof SyntaxError ? 'the output is not JSON' : undefined;
    if (reason === undefined) throw error;
    return [{label: `The extension cannot read the column view of this Pietto: ${shown(reason)}.`}];
  }
}

// The columns of a saved project, as the project preview runs Pietto: the same output limit
// and deadline, and any error output fails the run. A cancelled run has no result.
export async function relationColumns(binary: string, launcher: Launcher, root: string, token: Cancellation, withModels = false): Promise<Node[] | undefined> {
  const ran = await run(binary, explainArguments(launcher, root), 'explain --project', 64 * 1024 * 1024, 60_000, token);
  if (ran.status === 'cancelled') return undefined;
  if (ran.status === 'failed') return [{label: shown(ran.message)}];
  // No exit code: the interpreter was not found, or a signal stopped it.
  if (ran.exit === null) return [{label: 'Pietto explain --project stopped before it completed.'}];
  const columns = parseColumns(ran.stdout, ran.exit);
  if (!withModels || ran.exit !== 0) return columns;
  if (token.isCancellationRequested) return undefined;
  const described = await run(binary, describeArguments(launcher, root), 'describe --project', 64 * 1024 * 1024, 60_000, token);
  if (described.status === 'cancelled') return undefined;
  const models = described.status === 'failed' ? [{label: shown(described.message)}] : parseCatalog(described.stdout, described.exit);
  return [...columns, ...models];
}
