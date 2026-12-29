import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {downloadAndUnzipVSCode} from '@vscode/test-electron';

export const root = path.resolve(__dirname, '..', '..');

// A runner started from a VS Code terminal must not hand that editor's IPC hooks to
// the test editor, so only VSCODE_EXECUTABLE survives.
const configured = process.env.VSCODE_EXECUTABLE;
for (const key of Object.keys(process.env)) if (/^(?:VSCODE_|ELECTRON_)/.test(key)) delete process.env[key];

// The test editor: VSCODE_EXECUTABLE, or one download of PIETTO_VSCODE_VERSION (default stable).
export async function editor(): Promise<string> {
  const executable = configured ?? await downloadAndUnzipVSCode({version: process.env.PIETTO_VSCODE_VERSION ?? 'stable', cachePath: path.join(root, '.vscode-test')});
  if (!existsSync(executable)) throw new Error(`VS Code executable not found: ${executable}`);
  return process.env.VSCODE_EXECUTABLE = executable;
}

// The interpreter with pietto 0.1.10 or later that the test editor runs pietto lsp from.
export function python(): string {
  const executable = process.env.PIETTO_TEST_PYTHON ?? path.join(root, '.local', 'pietto-venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (!existsSync(executable)) throw new Error('Set PIETTO_TEST_PYTHON to a Python that has pietto 0.1.10 or later.');
  return executable;
}

export function pythonArguments(): string[] {
  const value: unknown = JSON.parse(process.env.PIETTO_TEST_PYTHON_ARGUMENTS ?? '[]');
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('PIETTO_TEST_PYTHON_ARGUMENTS must be a JSON array of strings.');
  return value;
}

// The reviewed server releases and their emission diagnostics changed in 0.2.8.
// Only test inputs use this information. The extension passes through the installed CLI's output.
export function emissionFixture() {
  const version = execFileSync(python(), [...pythonArguments(), '-I', '-B', '-c',
    'from importlib.metadata import version; print(version("pietto"))'], {encoding: 'utf8'}).trim();
  const legacy = /^0\.(?:1\.\d+|2\.[0-7])$/.test(version);
  return {
    from029: !/^0\.(?:1\.\d+|2\.[0-8])$/.test(version),
    postgres: legacy ? '18.6' : '18.7',
    mysql: legacy ? '8.4.12' : '8.4.13',
    identifierCase: legacy ? 'identifier_case_declaration_missing' : 'identifier_case_premise_missing',
    select: legacy ? 'SELECT' : "SELECT /*+ SET_VAR(optimizer_switch='derived_merge=on,firstmatch=on') */",
  };
}

export const quietEditor = {
  'extensions.autoUpdate': false,
  'extensions.autoCheckUpdates': false,
  'update.mode': 'none',
  'telemetry.telemetryLevel': 'off',
  'workbench.startupEditor': 'none',
  'files.hotExit': 'off',
};

// One saved module and contract for both the CLI and the editor host checks.
export function embeddedProject(dialect: 'duckdb' | 'sqlite') {
  const duck = dialect === 'duckdb';
  const module = 'main.pietto';
  const config = `schema_version = 2\n[sources]\ninclude = ["main.pietto"]\n[contract.${dialect}]\nemission_contract = "${dialect}.json"\n`;
  const source = `shape Item:\n    id: Int\n\nsource items: Item = ${duck ? 'duckdb.arrow' : 'sqlite.table'}("items")\n\nquery ids:\n    from items\n    select id\n`;
  const contract = JSON.stringify({
    format: 'pietto.emission-contract.v1', target: {family: dialect, release: duck ? '2.0.1' : '3.53.1'},
    sources: [{
      selector: {module, kind: 'source', name: 'items'}, relation: {namespace: duck ? 'arrow' : 'main', name: 'items'},
      scan: duck ? 'arrow_registration' : 'relation_rows',
      fields: [{ordinal: 0, name: 'id', column: 'id', representation: {storage: {kind: duck ? 'arrow_int64' : 'sqlite_integer'},
        nullable: false, domain: {kind: 'int_range', min: '-9223372036854775808', max: '9223372036854775807'}}}],
      premises: ['row_domain_matches', 'read_only_object'].map(key => ({key, scope: 'source', value: true})),
    }],
    environment: [{key: 'client_encoding', scope: 'statement', value: duck ? 'UTF8' : 'UTF-8'},
      {key: 'operator_environment', scope: 'statement', value: 'builtin_only'},
      {key: 'parameter_protocol', scope: 'statement', value: dialect + '_prepared'}],
  });
  return {'pietto.toml': config, [module]: source, [dialect + '.json']: contract};
}
