import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {runTests} from '@vscode/test-electron';
import {editor, embeddedProject, emissionFixture, python, pythonArguments, quietEditor, root} from './editor';

// The emission contract of the emit project: the README example's PostgreSQL contract for
// the source items of models/items.pietto.
const emission = emissionFixture();
const contract = {
  format: 'pietto.emission-contract.v1',
  target: {family: 'postgres', release: emission.postgres},
  sources: [{
    selector: {module: 'models/items.pietto', kind: 'source', name: 'items'},
    relation: {namespace: 'fixture', name: 'items'},
    scan: 'relation_rows',
    fields: [
      {ordinal: 0, name: 'id', column: 'item_id', representation: {storage: {kind: 'pg_int8'}, nullable: false, domain: {kind: 'int_range', min: '0', max: '100'}}},
      {ordinal: 1, name: 'label', column: 'item_label', representation: {storage: {kind: 'pg_text'}, nullable: false,
        domain: {kind: 'text', max_characters: 64, encoding: 'UTF8', collation: 'C', padding: 'NO PAD'}}},
    ],
    premises: [{key: 'row_domain_matches', scope: 'source', value: true}, {key: 'read_only_object', scope: 'source', value: true}],
  }],
  environment: [{key: 'client_encoding', scope: 'statement', value: 'UTF8'}, {key: 'operator_environment', scope: 'statement', value: 'builtin_only'}],
};

const salesContract = {
  ...contract,
  sources: [['purchases', 'id', 'amount'], ['lines', 'purchase_id', 'mode']].map(([name, ...fields]) => ({
    ...contract.sources[0],
    selector: {module: 'models.pietto', kind: 'source', name},
    relation: {namespace: 'shop', name},
    fields: fields.map((field, ordinal) => ({
      ...contract.sources[0].fields[field === 'mode' ? 1 : 0], ordinal, name: field, column: field,
    })),
  })),
  environment: [...contract.environment, {key: 'identifier_case', scope: 'statement', value: 'quoted_exact'},
    {key: 'parameter_protocol', scope: 'statement', value: 'postgres_extended'}],
};

// The acceptance workspace: an EXPLICIT_MODULES project, a second
// configuration that also selects them, files outside the project, and an
// emit project with an emission contract for project SQL preview.
export const fixture: Record<string, string> = {
  '.vscode/settings.json': '{"pietto.executablePath":"workspace-should-never-select-a-cli"}\n',
  'loose/names.pietto': `shape Purchase:
    id: Int
    amount: Decimal(12, 2)
    purchase_key = unique(id)

shape Line:
    purchase_id: Int
    mode: Text

relationship Belongs(l: Line, p: Purchase):
    l.purchase_id == p.id

source purchases: Purchase = postgres.table("shop.purchases")

source lines: Line = postgres.table("shop.lines")

FEE: Int = 1

model purchases:
    entries = lines on Belongs(entries, purchases)
    bucket = id + FEE
    revenue = sum(amount)

model lines:
    line_count = count()

query by_mode:
    from purchases
    let shipping = entries.mode
    group by shipping
    select shipping, revenue, n = entries.line_count

query price:
    from purchases
    let gross = round(amount, 2)
    select gross
`,
  'sales/pietto.toml': 'schema_version = 2\n\n[sources]\ninclude = ["*.pietto"]\n\n[contract.postgres]\nemission_contract = "contract.json"\n',
  'sales/contract.json': JSON.stringify(salesContract),
  'sales/request.json': JSON.stringify({format: 'pietto.request.v1', module: 'models.pietto', model: 'purchases',
    dimensions: ['mode = entries.mode'], measures: ['revenue', 'lines = entries.line_count'], order_by: ['mode']}, null, 2),
  'sales/models.pietto': `shape Purchase:
    id: Int
    amount: Int
    purchase_key = unique(id)

shape Line:
    purchase_id: Int
    mode: Text

relationship Belongs(l: Line, p: Purchase):
    l.purchase_id == p.id

source purchases: Purchase = postgres.table("shop.purchases")

source lines: Line = postgres.table("shop.lines")

model purchases:
    entries = lines on Belongs(entries, purchases)
    revenue = sum(amount)

model lines:
    line_count = count()

query first_purchases:
    from purchases
    select id, amount
    order by amount, id
    limit 5

query total_purchases:
    from purchases
    select sales = sum(amount)

check positive:
    from purchases
    ensure amount > 0

export model purchases, model lines
`,
  'sales/prepare.pietto': `shape Ticket:
    id: Int

change prepare:
    create table tickets: Ticket
    insert into tickets:
        id = 1
    delete from tickets:
        where id == 1
    drop table tickets
`,
  'project/pietto.toml': 'schema_version = 2\n\n[sources]\ninclude = ["models/*.pietto"]\n',
  'project/models/pietto.toml': 'schema_version = 2\n\n[sources]\ninclude = ["*.pietto"]\n',
  'project/models/users.pietto': 'shape User:\n    id: Int\n    email: Text | None\n\nsource users: User = postgres.table("public.users")\n\nexport (\n    shape User,\n    source users)\n',
  'project/models/report.pietto': 'from "models/users.pietto" import (\n    source users)\n\nquery emails:\n    from users\n    select:\n        id\n        emial\n',
  'project/models/facts.pietto': 'from "models/users.pietto" import (\n    shape User,\n    source users)\n\nshape Audit:\n    owner: User\n\nquery audit_users:\n    from users\n    select:\n        id\n',
  'loose/outside.pietto': 'from "models/users.pietto" import (\n    source users)\n\nquery emails:\n    from users\n    select:\n        id\n',
  'loose/preview.pietto': 'shape Item:\n    id: Int\n\nsource items: Item = postgres.table("public.items")\n\nquery item_ids:\n    from items\n    select:\n        id\n',
  'loose/legacy.pietto': 'shape User:\n    id: Int not null\n    email: Text nullable\n\nsource users: User = postgres.table("public.users")\n',
  'loose/manual.pietto': 'mode strict\nshape Legacy:\n    id: Int\n',
  'loose/format.pietto': 'shape Item:\n  id: Int\n\n\n\nsource items: Item = postgres.table("public.items")\n',
  'loose/preview-mysql.pietto': 'shape Item:\n    id: Int\n\nsource items: Item = mysql.table("fixture.items")\n\nquery item_ids:\n    from items\n    select:\n        id\n',
  'emit/pietto.toml': 'schema_version = 2\n\n[sources]\ninclude = ["models/*.pietto"]\n'
    + (emission.from029 ? '\n[contract.postgres]\nemission_contract = "contract.json"\n' : ''),
  'emit/contract.json': `${JSON.stringify(contract, null, 2)}\n`,
  'emit/models/items.pietto': 'shape Item:\n    id: Int\n    label: Text\n\nsource items: Item = postgres.table("fixture.items")\n\ntable active_items:\n    from items\n    select:\n        id\n        label\n\n'
    + 'query small_items:\n    from items\n    where id < 10\n    select:\n        id\n\nexport (\n    source items)\n',
  'emit/models/blocked.pietto': 'from "models/items.pietto" import (\n    source items)\n\nquery large_items:\n    from items\n    where id > 90\n    select:\n        id\n',
};

async function main() {
  // VS Code can start watching an entire parent Git checkout before it
  // watches the fixture. Keep the workspace and profile private to this run.
  const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), 'pietto-host-'));
  try {
    await runHost(scratch);
  } finally {
    rmSync(scratch, {recursive: true, force: true, maxRetries: 5});
  }
}

async function runHost(scratch: string) {
  if (emission.from029) for (const dialect of ['duckdb', 'sqlite'] as const) {
    for (const [name, text] of Object.entries(embeddedProject(dialect))) fixture[`${dialect}/${name}`] = text;
  }
  const executable = await editor();
  const installed = process.env.PIETTO_HOST_INSTALLED === '1';
  const workspace = path.join(scratch, 'workspace');
  const profile = path.join(scratch, 'profile');
  const extensions = installed ? process.env.PIETTO_HOST_EXTENSIONS : path.join(scratch, 'extensions');
  if (!extensions) throw new Error('The VSIX test requires an isolated extensions directory.');
  const driver = path.join(root, '.local', 'vsix-test-driver');
  for (const [name, text] of Object.entries(fixture)) {
    mkdirSync(path.dirname(path.join(workspace, name)), {recursive: true});
    writeFileSync(path.join(workspace, name), text);
  }
  for (const directory of [path.join(profile, 'User'), extensions, path.join(root, '.local'), path.join(root, 'artifacts')]) mkdirSync(directory, {recursive: true});
  writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({'pietto.pythonPath': python(), 'pietto.pythonArguments': pythonArguments(), ...quietEditor}, null, 2));
  if (installed) {
    // The installed extension is not a development extension, so an empty one carries the tests.
    mkdirSync(driver, {recursive: true});
    writeFileSync(path.join(driver, 'package.json'), JSON.stringify({name: 'pietto-vsix-test-driver', publisher: 'local-pietto-tests', version: '0.0.0', private: true, engines: {vscode: '^1.90.0'}, main: './extension.js'}, null, 2));
    writeFileSync(path.join(driver, 'extension.js'), 'exports.activate = function () {};\n');
  }
  const cli = process.env.PIETTO_TEST_CLI ?? path.join(path.dirname(python()), process.platform === 'win32' ? 'pietto.exe' : 'pietto');
  if (process.env.PIETTO_REQUIRE_TYPED === '1' && (!existsSync(cli) || pythonArguments().length)) {
    throw new Error('Set PIETTO_TEST_CLI to a local Pietto executable and clear PIETTO_TEST_PYTHON_ARGUMENTS to test the optional providers.');
  }
  await runTests({
    vscodeExecutablePath: executable,
    extensionDevelopmentPath: installed ? driver : root,
    extensionTestsPath: path.join(root, 'out', 'tests', 'host', 'index.js'),
    launchArgs: [workspace, `--user-data-dir=${profile}`, `--extensions-dir=${extensions}`, '--disable-gpu', ...(installed ? [] : ['--disable-extensions'])],
    extensionTestsEnv: {PIETTO_EMISSION: JSON.stringify(emission), PIETTO_HOST_ROOT: root, PIETTO_HOST_WORKSPACE: workspace, PIETTO_HOST_INSTALLED_PATH: installed ? process.env.PIETTO_HOST_INSTALLED_PATH : undefined,
      PIETTO_HOST_CLI: existsSync(cli) && !pythonArguments().length ? cli : undefined,
      PIETTO_REQUIRE_TYPED: process.env.PIETTO_REQUIRE_TYPED,
      PIETTO_TEST_OLD_PYTHON: process.env.PIETTO_TEST_OLD_PYTHON},
  });
}

// The Node tests read the fixture without starting an editor.
if (require.main === module) void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
