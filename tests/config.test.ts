import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {configKeys, projectConfig} from '../src/config';
import {emissionContract, projectFile} from '../src/project';

const modules = 'schema_version = 2\n[sources]\ninclude = ["*.pietto"]\n';
const packages = `schema_version = 4
[package]
namespace = "example"
name = "sales"
path = "."
version = "1.0.0"
[capability_environment]
`;

test('configuration hints and paths follow TOML tables, comments, quoting and schema types', () => {
  for (const project of [modules, packages]) {
    assert.deepEqual(projectConfig(project + `
# [contract.postgres]
[contract.'sqlite']
emission_contract = "contracts/file #2.json"
snapshot = "snapshots/before.json"
[contract.mysql]
emission_contract = 'mysql.json'
[contract.duckdb]
snapshot = "db.json"
`), {ok: true, contracts: {sqlite: 'contracts/file #2.json', mysql: 'mysql.json'}});
  }
  assert.deepEqual(projectConfig('schema_version = 2\ncontract.postgres.emission_contract = "pg.json"\nsources.include = ["*.pietto"]'),
    {ok: true, contracts: {postgres: 'pg.json'}});
  assert.deepEqual(projectConfig(modules), {ok: true, contracts: {}});
  assert.deepEqual(configKeys('sch'), ['schema_version']);
  assert.ok(configKeys(modules + '[contract.sq').includes('contract.sqlite'));
  assert.deepEqual(configKeys(modules + '[contract.duckdb] # local\nem'), ['emission_contract', 'snapshot']);
  assert.deepEqual(configKeys(modules + 'exclude = '), []);
  assert.deepEqual(configKeys('[unknown]\n'), []);
});

test('configuration problems include malformed paths and syntax without printing the document', () => {
  for (const source of [
    modules.replace('2', '2.0'), modules.replace('2', '4'), modules.replace('2', 'true'),
    modules.replace('["*.pietto"]', '[]'), modules + '[contract.other]\n', modules + '[contract.duckdb]\nwrong = 4',
    modules + '[contract.postgres]\nemission_contract = "a"\nemission_contract = "b"',
    modules.replace('2', '1') + '[contract.sqlite]\n', packages.replace('[capability_environment]', ''),
    ...['', 'a//file', 'dir/.', '../x', '/x', 'C:/x', 'abc\\outside', false, []]
      .map(value => modules + '[contract.mysql]\nemission_contract = ' + JSON.stringify(value)),
  ]) assert.equal(projectConfig(source).ok, false, JSON.stringify(source));
  const result = projectConfig(modules + '# local text\n[broken\n');
  assert.ok(!result.ok);
  assert.equal(result.line, 5);
  assert.doesNotMatch(result.message, /local text/);
});

test('project file resolution accepts only a regular file under the selected root', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pietto-editor-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(path.join(root, 'models'));
  const file = path.join(root, 'models', 'saved.pietto');
  writeFileSync(file, '');
  assert.equal(await projectFile(root, 'models/saved.pietto'), file);
  for (const relative of ['models', 'missing', 'models/../models/saved.pietto', 'models\\saved.pietto', file]) {
    assert.equal(await projectFile(root, relative), undefined);
  }
  if (process.platform !== 'win32') {
    symlinkSync(file, path.join(root, 'linked.pietto'));
    symlinkSync(path.dirname(file), path.join(root, 'linked'));
    assert.equal(await projectFile(root, 'linked.pietto'), undefined);
    assert.equal(await projectFile(root, 'linked/saved.pietto'), undefined);
  }
});

test('preview and diagnostics select only the saved root and dialect, after explicit overrides', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pietto-editor-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const other = path.join(root, 'other');
  mkdirSync(other);
  const config = path.join(root, 'pietto.toml');
  writeFileSync(config, modules + `
[contract.postgres]
emission_contract = "db/a.json"
[contract.duckdb]
emission_contract = 'db/b.json'
[contract.sqlite]
snapshot = "db/c.json"`);
  writeFileSync(path.join(other, 'pietto.toml'), packages + '[contract.postgres]\nemission_contract = "other.json"\n');
  const ready = (contract: string) => ({status: 'ready', contract});
  assert.deepEqual(await emissionContract(root, 'postgres', ''), ready('db/a.json'));
  assert.deepEqual(await emissionContract(root, 'duckdb', undefined), ready('db/b.json'));
  assert.deepEqual(await emissionContract(other, 'postgres', ''), ready('other.json'));
  assert.deepEqual(await emissionContract(root, 'postgres', 'setting.json'), ready('setting.json'));
  assert.deepEqual(await emissionContract(root, 'postgres', 'setting.json', 'key.json'), ready('key.json'));
  for (const family of ['sqlite', 'mysql'] as const) assert.equal((await emissionContract(root, family, '')).status, 'missing');
  for (const argument of [false, null, '', ' ', '../a', '/a', './a', 'a//b', 'a\\b', '--a\nb']) {
    assert.equal((await emissionContract(root, 'postgres', 'setting.json', argument)).status, 'invalid');
  }
  assert.equal((await emissionContract(root, 'postgres', '../x')).status, 'invalid');
  for (const input of [modules + '[bad', '\ufeff' + modules, Buffer.from([255])]) {
    writeFileSync(config, input);
    assert.equal((await emissionContract(root, 'postgres', '')).status, 'invalid');
    assert.deepEqual(await emissionContract(root, 'postgres', 'contract.json'), ready('contract.json'));
  }
  if (process.platform !== 'win32') {
    rmSync(config);
    symlinkSync(path.join(other, 'pietto.toml'), config);
    assert.equal((await emissionContract(root, 'postgres', '')).status, 'invalid');
  }
});
