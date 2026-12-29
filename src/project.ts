import {constants} from 'node:fs';
import {lstat, open} from 'node:fs/promises';
import * as path from 'node:path';
import {projectConfig} from './config';
import {Dialect} from './launch';
import {isRelative} from './target';

// Workspace paths from a compiler response are never absolute filenames or URIs.
// Recheck each component, including links to another directory inside the root.
export async function projectFile(root: string, relative: string): Promise<string | undefined> {
  if (!path.isAbsolute(root) || !isRelative(relative)) return undefined;
  let file = root;
  try {
    for (const part of relative.split('/')) {
      if (!(await lstat(file)).isDirectory()) return undefined;
      file = path.join(file, part);
    }
    if ((await lstat(file)).isFile()) return file;
  } catch {
    // The root or an asset can disappear between listing it and clicking its entry.
  }
  return undefined;
}

export async function savedText(root: string, relative: string, maxBytes = Infinity): Promise<string | undefined> {
  const file = await projectFile(root, relative);
  if (!file) return undefined;
  try {
    const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await input.stat();
      if (stat.isFile() && stat.size <= maxBytes) {
        return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(await input.readFile());
      }
    } finally {
      await input.close();
    }
  } catch {
    // Never retry a failed read through another path.
  }
  return undefined;
}

type Contract = {status: 'ready'; contract: string} | {status: 'invalid' | 'missing'; message: string};

// CLI options take a literal project-relative path. The compiler opens and
// validates the contract, including its target. A snapshot cannot substitute for it.
export async function emissionContract(root: string, dialect: Dialect, setting: unknown, argument?: unknown): Promise<Contract> {
  if (argument !== undefined || (setting !== undefined && setting !== '')) {
    const value = argument !== undefined ? argument : setting;
    return isRelative(value) && value.trim() ? {status: 'ready', contract: value}
      : {status: 'invalid', message: `${argument !== undefined ? 'The emissionContract argument' : 'pietto.emissionContract'} must be a normalized project-relative file path with / separators.`};
  }
  const text = await savedText(root, 'pietto.toml');
  if (text === undefined) return {status: 'invalid', message: 'Could not read the saved pietto.toml under this project root.'};
  const config = projectConfig(text);
  if (!config.ok) return {status: 'invalid', message: `pietto.toml (line ${config.line}): ${config.message}`};
  const contract = config.contracts[dialect];
  return contract ? {status: 'ready', contract}
    : {status: 'missing', message: `Set emission_contract in [contract.${dialect}] of pietto.toml or set pietto.emissionContract to a path such as contracts/${dialect}.json.`};
}
