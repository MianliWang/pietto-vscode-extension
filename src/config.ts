import {parse, TomlError} from 'smol-toml';
import {Dialect, dialects, isDialect} from './launch';
import {isRecord, shown} from './values';
import {isRelative} from './target';

export type ProjectConfig =
  | {ok: true; contracts: Partial<Record<Dialect, string>>}
  | {ok: false; message: string; line: number; column: number};

const problem = (message: string, line = 1, column = 1): ProjectConfig => ({ok: false, message, line, column});
const keys: Record<string, readonly string[]> = {
  sources: ['include', 'exclude'],
  package: ['path', 'name', 'namespace', 'version', 'sha256'],
  capability_environment: ['profiles', 'targets'],
  contract: dialects,
};
const contractKeys = ['emission_contract', 'snapshot'];
const isTable = (v: unknown): v is Record<string, unknown> => isRecord(v) && !(v instanceof Date);
const list = (v: unknown) => Array.isArray(v) && v.every(item => typeof item === 'string');

// Check the editor-facing structure. The compiler remains the authority on project
// membership, package identity, globs, capability profiles and target compatibility.
export function projectConfig(source: string): ProjectConfig {
  if (source.startsWith('\uFEFF')) return problem('Save pietto.toml as UTF-8 without a byte-order mark.');
  let doc: Record<string, unknown>;
  try {
    doc = parse(source, {integersAsBigInt: true, unsafeKeyBehaviour: 'throw'});
  } catch (error) {
    // Parser code frames can include adjacent lines of the user's configuration.
    return error instanceof TomlError ? problem(shown(error.message.split('\n')[0]), error.line, error.column)
      : problem('Could not read the TOML structure.');
  }
  const version = doc.schema_version;
  if (version !== 1n && version !== 2n && version !== 3n && version !== 4n) {
    return problem('schema_version must be the integer 1, 2, 3 or 4.');
  }
  const required = version < 3n ? ['sources'] : version === 3n ? ['package'] : ['package', 'capability_environment'];
  const allowed = ['schema_version', ...required];
  if (version === 2n || version === 4n) allowed.push('contract');
  for (const field of Object.keys(doc)) {
    if (!allowed.includes(field)) return problem(`Unknown key ${shown(field)} for schema ${version}.`);
    if (field === 'schema_version') continue;
    const table = doc[field];
    if (!isTable(table)) return problem(`Expected [${field}].`);
    for (const item of Object.keys(table)) {
      if (!keys[field].includes(item)) return problem(`Unknown ${field} key ${shown(item)}. Expected ${keys[field].join(', ')}.`);
    }
  }
  for (const field of required) if (!isTable(doc[field])) return problem(`Schema ${version} requires [${field}].`);
  if (isTable(doc.sources)) {
    const {include, exclude} = doc.sources;
    if (!Array.isArray(include) || !include.length || !list(include)) return problem('sources.include needs a non-empty array of strings.');
    if (exclude !== undefined && !list(exclude)) return problem('sources.exclude must be an array of strings.');
  }
  if (isTable(doc.package)) {
    for (const key of keys.package) {
      const value = doc.package[key];
      if (key === 'sha256' && value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) return problem(`package.${key} needs a non-empty string.`);
    }
  }
  const contracts: Partial<Record<Dialect, string>> = {};
  if (isTable(doc.contract)) {
    for (const [family, table] of Object.entries(doc.contract)) {
      if (!isDialect(family) || !isTable(table)) return problem(`Expected [contract.${shown(family)}].`);
      for (const [key, value] of Object.entries(table)) {
        if (!contractKeys.includes(key)) return problem(`Unknown key in [contract.${family}]. Use ${contractKeys.join(' or ')}.`);
        if (!isRelative(value)) return problem(`contract.${family}.${key} must be a normalized project-relative path with / separators.`);
        if (key === 'emission_contract') contracts[family] = value;
      }
    }
  }
  return {ok: true, contracts};
}

// Completion must also work in an unfinished table header where TOML cannot parse yet.
export function configKeys(before: string): readonly string[] {
  const lines = before.split(/\r\n?|\n/);
  const current = lines.pop() ?? '';
  if (/^\s*\[/.test(current)) return ['sources', 'package', 'capability_environment', ...dialects.map(item => `contract.${item}`)];
  if (!/^\s*\w*$/.test(current)) return [];
  const heading = lines.reverse().find(line => /^\s*\[/.test(line));
  if (!heading) return ['schema_version'];
  const section = /^\s*\[\s*([\w.]+)\s*\]/.exec(heading)?.[1];
  if (section && dialects.some(family => section === `contract.${family}`)) return contractKeys;
  return section === 'package' || section === 'sources' ? keys[section] : [];
}
