import * as vscode from 'vscode';
import {Dialect, toWsl} from './launch';
import {emissionContract, savedText} from './project';
import {Review} from './review';
import {isRecord} from './values';

type Project = {root: string; module: string};
export const option = (options: unknown, key: string) => isRecord(options) ? options[key] : undefined;
const message = (text: string) => { void vscode.window.showInformationMessage(text); return undefined; };

export async function selectedContract(document: vscode.TextDocument, root: string, dialect: Dialect, options: unknown, current: () => boolean) {
  const selected = await emissionContract(root, dialect, vscode.workspace.getConfiguration('pietto', document.uri).get('emissionContract'), option(options, 'emissionContract'));
  if (!current()) return undefined;
  return selected.status === 'ready' ? selected.contract : message(selected.message);
}

// Declaration lines offer names, never authority. The CLI must select one owner
// and the response must confirm that exact name, source, dialect and mode.
async function chooseOwner(document: vscode.TextDocument, kind: 'check' | 'change' | 'advice', options: unknown) {
  const editor = vscode.window.activeTextEditor;
  const line = editor?.document === document ? editor.selection.active.line : -1;
  const declarations: {label: string; name: string; owner: string; line: number}[] = [];
  let enclosing: number | undefined;
  for (let i = 0; i < document.lineCount; i++) {
    const text = document.lineAt(i).text;
    if (i <= line && /^[A-Za-z_]/.test(text)) enclosing = i;
    const match = /^(query|table|change|check) +([A-Za-z_][A-Za-z_0-9]*)\b/.exec(text);
    if (!match) continue;
    const [, owner, name] = match;
    if ((owner === 'change') !== (kind === 'change') || (owner === 'check' && kind === 'advice')) continue;
    declarations.push({label: `${owner} ${name}`, name, owner, line: i});
  }
  const requested = option(options, 'name');
  if (requested !== undefined) {
    if (typeof requested !== 'string' || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(requested)) return message('Give a valid Pietto name.');
    if (kind !== 'advice') return {name: requested, owner: kind};
    const named = declarations.filter(item => item.name === requested);
    return named.length === 1 ? named[0] : message('Choose one query or table declared in this module.');
  }
  const active = declarations.find(item => item.line === enclosing);
  if (active) return active;
  if (kind !== 'check' && declarations.length === 1) return declarations[0];
  if (!declarations.length && kind !== 'check') return message(kind === 'change' ? 'Open a file with a change block.' : 'Open a module with a query or table.');
  if (kind === 'check') declarations.push({label: 'Enter a rule name…', name: '', owner: 'check', line: -1});
  const picked = await vscode.window.showQuickPick(declarations, {title: `Select a declaration for ${kind} preview`});
  if (!picked || picked.name) return picked;
  const name = await vscode.window.showInputBox({title: 'Pietto check', placeHolder: 'orders.order_key',
    validateInput: text => /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(text) ? undefined : 'Enter a rule, table or query name.'});
  return name ? {name, owner: 'check'} : undefined;
}

export async function selectReview(document: vscode.TextDocument, kind: Review['kind'], dialect: Dialect, options: unknown,
  project: Project | undefined, wsl: boolean, current: () => boolean): Promise<Review | undefined> {
  const mapped = (file: string) => wsl ? toWsl(file) : file;
  const source = project?.module ?? mapped(document.uri.fsPath);
  if (kind === 'request') {
    if (!project) return undefined;
    const input = await savedText(project.root, project.module, 1024 * 1024);
    if (!current()) return undefined;
    if (input === undefined || input !== document.getText()) return message('Open the saved UTF-8 request under its project root (at most 1 MiB, no links or BOM).');
    let value: unknown;
    try { value = JSON.parse(input); } catch { return message('Fix the JSON syntax before previewing this request.'); }
    if (!isRecord(value) || value.format !== 'pietto.request.v1' || typeof value.module !== 'string' || typeof value.model !== 'string') {
      return message('Select a pietto.request.v1 JSON file with a model and module.');
    }
    const contract = await selectedContract(document, project.root, dialect, options, current);
    return contract ? {kind, input, module: value.module, model: value.model, root: mapped(project.root), dialect, contract} : undefined;
  }
  const choice = await chooseOwner(document, kind, options);
  if (!choice || !current()) return undefined;
  const {name, owner} = choice;
  if (kind === 'change') return {kind, source, name, dialect, root: project && mapped(project.root)};
  if (!project) return kind === 'check' ? {kind, source, name, dialect} : undefined;
  const contract = await selectedContract(document, project.root, dialect, options, current);
  if (!contract) return undefined;
  const target = {root: mapped(project.root), dialect, contract, name};
  if (kind === 'check') return {kind, ...target, source};
  return owner === 'query' || owner === 'table' ? {kind, ...target, module: source, owner} : undefined;
}
