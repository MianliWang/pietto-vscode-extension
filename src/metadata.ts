import {createHash} from 'node:crypto';
import {isRecord, shown} from './values';

// This text goes in a separate read-only buffer. Never interpolate metadata into SQL.
class Invalid extends Error {}
function requireValue(condition: unknown): asserts condition {
  if (!condition) throw new Invalid();
}
function label(value: unknown): string {
  requireValue(typeof value === 'string' && value.length > 0);
  return shown(value);
}
function names(value: unknown): string {
  requireValue(Array.isArray(value) && value.every(name => typeof name === 'string'));
  return shown(JSON.stringify(value));
}
function columns(values: unknown, nested = false): string[] {
  requireValue(Array.isArray(values));
  return values.map((column, ordinal) => {
    requireValue(isRecord(column) && column.ordinal === ordinal && typeof column.nullable === 'boolean');
    const type = column.logical_type;
    requireValue(isRecord(type));
    const prefix = `${label(column.label)}: `;
    const suffix = column.nullable ? ' | None' : '';
    if (type.kind === 'collection') {
      requireValue(!nested);
      return `${prefix}collection(${columns(type.element, true).join(', ')})${suffix}`;
    }
    let name = label(type.name);
    const params = type.parameters;
    if (isRecord(params) && Number.isSafeInteger(params.precision) && Number.isSafeInteger(params.scale)) {
      name += `(${params.precision}, ${params.scale})`;
    } else if (params != null) {
      name += ` ${shown(JSON.stringify(params))}`;
    }
    return prefix + name + suffix;
  });
}

function measures(value: unknown): string[] {
  requireValue(isRecord(value) && Array.isArray(value.outputs) && Array.isArray(value.branches) && Array.isArray(value.totals));
  const branches = new Set<number>();
  for (const branch of value.branches) {
    requireValue(isRecord(branch) && typeof branch.branch === 'number' && Number.isSafeInteger(branch.branch) &&
      branch.branch >= 0 && !branches.has(branch.branch));
    branches.add(branch.branch);
  }
  const lines = [`Measure reads (${label(value.plan)})    group_keys: ${names(value.group_keys)}`];
  // One output can read a numerator and a total. The compiler reports the
  // additivity of each read, never permission to sum a derived output.
  for (const read of value.outputs) {
    requireValue(isRecord(read) && typeof read.additive === 'boolean' && isRecord(read.member));
    requireValue(read.branch === null || (typeof read.branch === 'number' && branches.has(read.branch)));
    requireValue(Array.isArray(read.overlap_keys) && read.additive === (read.overlap_keys.length === 0));
    const owner = read.output === null ? '(having)' : label(read.output);
    const member = `${label(read.member.model)}.${label(read.member.name)}`;
    lines.push(`${read.additive ? '  ' : '! '}${owner}    additive: ${read.additive}    overlap_keys: ${names(read.overlap_keys)}`,
      `    ${label(read.read)}  ←  ${member}    branch: ${shown(read.branch)}`);
  }
  lines.push('Read these entries together. A ratio of additive inputs need not be additive.');
  for (const branch of value.branches) {
    let line = `  Branch ${branch.branch}    ${label(branch.strategy)}`;
    if (branch.grain_key != null) {
      requireValue(isRecord(branch.grain_key));
      line += `    grain: ${names(branch.grain_key.fields)}`;
    }
    if (branch.total_by !== undefined) line += `    total_by: ${names(branch.total_by)}`;
    lines.push(line);
  }
  for (const total of value.totals) {
    requireValue(isRecord(total) && Array.isArray(total.branches) && total.branches.every(id => branches.has(id)));
    lines.push(`  Total by ${names(total.by)}    ${label(total.join)}    branches: ${JSON.stringify(total.branches)}`);
  }
  return lines;
}

function orderItems(sql: string, ranges: unknown): string[] {
  requireValue(Array.isArray(ranges));
  const items = ranges.filter(range => range?.kind === 'expression_range' && range.role === 'order_item');
  if (!items.length) return [];
  const bytes = Buffer.from(sql);
  const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
  return items.map(({start, end}) => {
    requireValue(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end && end <= bytes.length);
    const text = decoder.decode(bytes.subarray(start, end));
    return `  ${shown(text)}    [${start}, ${end})`;
  });
}

function advice(value: unknown, sql: string): string[] {
  requireValue(isRecord(value) && value.format === 'pietto.index-advice.v1' && Array.isArray(value.candidates));
  requireValue(createHash('sha256').update(sql).digest('hex') === value.statement_sha256);
  const lines = ['Index candidates for review', `  Plan: ${label(value.plan)}    Reason: ${label(value.reason)}`];
  if (value.candidate_pairs_upper_bound != null) {
    const bound = value.candidate_pairs_upper_bound;
    requireValue(Number.isSafeInteger(bound) || (typeof bound === 'string' && /^\d+$/.test(bound)));
    lines.push(`  Candidate pairs (upper bound): ${bound}`);
  }
  if (!value.candidates.length) lines.push('  No candidate reported.');
  for (const item of value.candidates) {
    requireValue(isRecord(item) && Array.isArray(item.keys) && item.keys.length);
    lines.push(`  ${label(item.namespace)}.${label(item.relation)}    ${label(item.kind)}`,
      `    Keys in order: ${item.keys.map(label).join(', ')}`,
      `    Applies when: ${label(item.applies_when)}`, `    Counterexample: ${label(item.counterexample)}`);
  }
  return lines;
}

// A malformed section invalidates the report as a whole. A missing optional
// section says nothing about the physical plan or the additivity of an output.
export function inspectEmission(fields: Record<string, unknown>): string | undefined {
  try {
    requireValue(fields.status === 'VERIFIED' && typeof fields.sql === 'string' && fields.sql.trim() && isRecord(fields.target));
    const lines = [`${label(fields.target.family)} ${label(fields.target.release)}    ${label(fields.format)} VERIFIED`];
    if (fields.measures !== undefined) lines.push('', ...measures(fields.measures));
    const outputs = columns(fields.columns);
    if (outputs.length) lines.push('', 'Columns', ...outputs.map(item => '  ' + item));
    const orders = orderItems(fields.sql, fields.ranges);
    if (orders.length) lines.push('', 'Order expressions in emitted SQL (UTF-8 byte offsets)', ...orders);
    if (fields.index_advice !== undefined) lines.push('', ...advice(fields.index_advice, fields.sql));
    return lines.join('\n');
  } catch (error) {
    if (error instanceof Invalid || error instanceof TypeError || error instanceof RangeError) return undefined;
    throw error;
  }
}
