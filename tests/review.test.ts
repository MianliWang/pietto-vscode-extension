import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {commandArguments} from '../src/launch';
import {inspectEmission} from '../src/metadata';
import {parseProjectPreview} from '../src/preview';
import {migrationList, parseReview, Review, reviewArguments, reviewSql} from '../src/review';
import {emissionFixture, python, pythonArguments} from './editor';
import {fixture} from './runHost';

const token = {onCancellationRequested: () => ({dispose() {}})};
const postgres = {dialect: 'postgres', contract: '-contract name.json', root: '/project space'} as const;
const statement = 'SELECT \'🦆\' AS city ORDER BY city DESC NULLS LAST';
const key = 'city DESC NULLS LAST';
const size = Buffer.byteLength(statement);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const column = {logical_type: {kind: 'builtin', name: 'Text', parameters: null}, ordinal: 0, label: 'city', nullable: true};
const fields = {format: 'pietto.sql-emission.v1', status: 'VERIFIED', sql: statement, columns: [column],
  target: {family: 'postgres', release: '18.7'}, ranges: [{role: 'order_item', kind: 'expression_range', start: size - key.length, end: size}]};
const member = {name: 'totals', model: 'sales'};
const measure = {branch: 0, output: 'share', read: 'share', member, additive: false, overlap_keys: ['mode']};
const measures = {plan: 'merged', group_keys: ['mode'], outputs: [measure, {...measure, branch: 1, additive: true, overlap_keys: []}],
  branches: [{branch: 0, strategy: 'distinct_keys', grain_key: {fields: ['id']}}, {branch: 1, strategy: 'direct', total_by: []}],
  totals: [{branches: [1], by: [], join: 'cross'}]};

test('inspection uses UTF-8 order ranges and preserves all reads of a derived measure, totals and nested columns', () => {
  const nested = {...column, nullable: false, label: 'lines', logical_type: {kind: 'collection', name: null, element: [column]}};
  const text = inspectEmission({...fields, measures, columns: [nested]})!;
  assert.ok(text.includes('lines: collection(city: Text | None)'));
  assert.ok(text.includes(key));
  assert.match(text, /! share +additive: false +overlap_keys: \["mode"\].+share +additive: true +overlap_keys: \[\]/s);
  assert.match(text, /distinct_keys +grain: \["id"\].+total_by: \[\].+Total by \[\] +cross/s);
  const invalid = [
    {ranges: [{...fields.ranges[0], start: 9}]}, {ranges: [{...fields.ranges[0], end: size + 1}]},
    {measures: {...measures, outputs: [measure, {...measure, additive: 'true'}]}},
    {measures: {...measures, outputs: [{...measure, branch: 4}]}},
    {measures: {...measures, outputs: [{...measure, additive: true}]}},
    {measures: {...measures, outputs: [{...measure, overlap_keys: []}]}},
    {measures: {...measures, branches: [...measures.branches, measures.branches[0]]}},
    {measures: {...measures, totals: [{...measures.totals[0], branches: [999]}]}},
    {measures: {...measures, outputs: [{...measure, overlap_keys: 'mode'}]}},
    {columns: [{...column, nullable: 'unknown'}]}, {columns: [{...column, ordinal: 1}]},
  ];
  for (const broken of invalid) assert.equal(inspectEmission({...fields, ...broken}), undefined);
});

test('index candidates require matching SQL and both applicability and counterexample', () => {
  const owner = {module: 'people.pietto', kind: 'query', name: 'oldest'};
  const advice: Review = {...postgres, kind: 'advice', module: owner.module, name: owner.name, owner: 'query'};
  const candidate = {kind: 'ordered_limit', namespace: 'public', relation: 'cities', keys: ['"city" DESC NULLS LAST'],
    applies_when: 'small LIMIT\nsecond line', counterexample: 'large OFFSET'};
  const index_advice = {format: 'pietto.index-advice.v1', plan: 'baseline', reason: 'ordered_limit',
    candidates: [candidate], statement_sha256: sha(statement)};
  const doc = {...fields, request: {owner}, index_advice};
  const read = (changes: object) => parseReview(JSON.stringify({...doc, ...changes}), 0, advice);
  const result = read({});
  assert.ok(result.status === 'ready');
  assert.equal(result.items[0].text, statement);
  assert.match(result.items[0].summary!, /Keys in order: "city" DESC NULLS LAST.+small LIMIT\\x0asecond line.+Counterexample: large OFFSET/s);
  for (const change of [{sql: statement + ' '}, {request: {owner: {...owner, kind: 'table'}}}, {index_advice: undefined},
    {index_advice: {...index_advice, candidates: [{...candidate, counterexample: null}]}}]) assert.equal(read(change).status, 'failed');
  const batch = {format: 'pietto.sql-emission.batch.v1', failure: null, status: 'VERIFIED',
    items: [{owner: {...owner, name: 'unrelated'}, document: doc}]};
  assert.equal(parseProjectPreview(JSON.stringify(batch), 0, owner.module, 'postgres').status, 'failed');
});

test('a model request is bound to the exact input, module, model, target and exit code', () => {
  const input = JSON.stringify({format: 'pietto.request.v1', module: 'sales.pietto', model: 'sales', measures: ['revenue']});
  const request: Review = {...postgres, kind: 'request', input, model: 'sales', module: 'sales.pietto'};
  const owner = {model: {name: 'sales', module: 'sales.pietto'}, request: '-'};
  const inputInfo = {request: '-', sha256: sha(input), byte_count: Buffer.byteLength(input)};
  const source = (entry: object) => ({owner, sources: [{...inputInfo, ...entry}]});
  const doc = {...fields, measures, request: source({})};
  const read = (changes: object, exit = 0) => parseReview(JSON.stringify({...doc, ...changes}), exit, request);
  assert.deepEqual(reviewArguments(request), ['emit-sql', '--project=/project space', '--request=-',
    '--emission-contract=-contract name.json', '--dialect=postgres', '--format=json']);
  assert.equal(read({}).status, 'ready');
  for (const change of [{request: source({sha256: sha(input + '\n')})}, {request: source({byte_count: 2})},
    {request: {...doc.request, owner: {...owner, request: 'x'}}}, {request: {...doc.request, owner: {...owner, model: {name: 'other'}}}},
    {target: {...fields.target, family: 'mysql'}}, {format: 'future'}, {measures: {}}]) assert.equal(read(change).status, 'failed');
  assert.equal(read({}, 1).status, 'failed');
  assert.equal(read({}, 2).status, 'failed');
});

test('a change with any unverifiable statement never yields a partial review', () => {
  const change: Review = {kind: 'change', name: 'cleanup', source: '/my project/main.pietto', dialect: 'sqlite'};
  const stmt = {kind: 'drop_table', binding: 'unknown', columns: 'external_unverified', namespace: 'not_checked',
    temporary_objects: 'not_checked', sql: 'DROP TABLE "t"', review: 'removes_table_and_data', line: 3, column: 5};
  const doc = {format: 'pietto.change-sql.v1', command: 'emit-change', catalog: 'not_read', execution: 'not_run',
    ok: true, errors: [], diagnostics: [], external_tables: ['t'], statements: [stmt], path: change.source, name: 'cleanup', dialect: 'sqlite'};
  const read = (changes: object) => parseReview(JSON.stringify({...doc, ...changes}), 0, change);
  assert.equal(read({}).status, 'ready');
  for (const change of [{execution: 'ran'}, {catalog: 'read'}, {path: 'outside.pietto'}, {ok: false}, {name: 'other'},
    {statements: [stmt, {...stmt, review: undefined}]}, {statements: [{...stmt, kind: 'delete'}]}, {statements: []}]) {
    assert.equal(read(change).status, 'failed');
  }
});

test('the real CLI compiles requests, selected checks, change reviews and migration lists without modifying the project', async t => {
  if (!emissionFixture().from029) return t.skip('Model requests and checks require Pietto 0.2.9.');
  const root = mkdtempSync(path.join(tmpdir(), "Pietto review ' "));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  for (const [name, text] of Object.entries(fixture)) if (name.startsWith('sales/')) writeFileSync(path.join(root, name.slice(6)), text);
  const common = {...postgres, root, contract: 'contract.json', module: 'models.pietto'};
  const input = fixture['sales/request.json'];
  const run = (request: Review) => reviewSql(python(), pythonArguments(), request, token);
  const request = {...common, kind: 'request', model: 'purchases', input} as const;
  const result = await run(request);
  assert.ok(result.status === 'ready', JSON.stringify(result).slice(0, 400));
  assert.match(result.items[0].summary!, /! revenue +additive: false +overlap_keys: \["mode"\]/);
  assert.match(result.items[0].summary!, /lines +additive: true +overlap_keys: \[\]/);
  const refused = await run({...request, input: input.replace('revenue', 'nonexistent')});
  assert.ok(refused.status === 'ready' && !refused.items[0].sql);
  assert.match(refused.items[0].text, /BLOCKED|INPUT_REJECTED/);
  const checks = await run({...common, kind: 'check', source: common.module, name: 'first_purchases'});
  assert.ok(checks.status === 'ready');
  assert.ok(checks.items.some(item => item.label.includes('not_null')));
  const named = await run({...common, kind: 'check', source: common.module, name: 'positive'});
  assert.ok(named.status === 'ready');
  assert.deepEqual(named.items.map(item => item.label), ['Violation count · positive', 'Violating rows · positive']);
  const change = await run({...common, kind: 'change', source: 'prepare.pietto', name: 'prepare'});
  assert.ok(change.status === 'ready');
  assert.match(change.items[0].text, /! predicate_may_match_every_row.+DELETE.+! removes_table_and_data.+DROP TABLE/s);
  const file = path.join(root, 'prepare.pietto');
  const standalone = await run({kind: 'change', source: file, name: 'prepare', dialect: 'postgres'});
  assert.ok(standalone.status === 'ready');
  assert.equal((await run({kind: 'change', source: file, name: 'missing', dialect: 'postgres'})).status, 'refused');
  const since = await migrationList(python(), pythonArguments(), {root}, '0.2.8', token);
  assert.ok(since.status === 'ready');
  assert.match(since.items[0].text, /sum\(amount\).*None/);
  assert.equal((await migrationList(python(), pythonArguments(), {file}, '--write', token)).status, 'failed');
  const advice = await run({...common, kind: 'advice', owner: 'query', name: 'first_purchases'});
  const help = execFileSync(python(), commandArguments(pythonArguments(), ['emit-sql', '--help']), {encoding: 'utf8'});
  if (help.includes('--index-advice')) {
    assert.ok(advice.status === 'ready');
    assert.match(advice.items[0].summary!, /Index candidates for review.+Keys in order:.+Counterexample:/s);
  } else {
    assert.ok(advice.status === 'failed' && advice.message.includes('does not offer --index-advice'));
  }
  for (const [name, text] of Object.entries(fixture)) if (name.startsWith('sales/')) assert.equal(readFileSync(path.join(root, name.slice(6)), 'utf8'), text);
});
