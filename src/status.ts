import * as path from 'node:path';
import * as vscode from 'vscode';
import {LanguageClient, State} from 'vscode-languageclient/node';
import {dialects, isDialect, projectsOf} from './launch';
import {dialectNames} from './preview';
import {shown} from './values';

export function statusBar(context: vscode.ExtensionContext, roots: () => string[], client: () => LanguageClient | undefined) {
  const item = vscode.window.createStatusBarItem('pietto.environment', vscode.StatusBarAlignment.Right, 30);
  item.name = 'Pietto environment';
  const command = 'pietto._environment';
  const refresh = () => {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || doc.languageId !== 'pietto') {
      item.hide();
      return;
    }
    if (!vscode.workspace.isTrusted) {
      item.text = '$(lock) Pietto · Restricted';
      item.tooltip = 'Language server and compiler commands are off in Restricted Mode.';
      item.command = undefined;
      item.show();
      return;
    }
    const matches = doc.uri.scheme === 'file' ? projectsOf(doc.uri.fsPath, roots()) : [];
    const scope = matches.length === 0 ? 'Single file' : matches.length > 1 ? 'Overlapping roots' :
      `Root ${shown(path.basename(matches[0].root) || matches[0].root).replaceAll('$(', '\\$(')}`;
    const target = vscode.workspace.getConfiguration('pietto', doc.uri).get('sqlDialect');
    const dialect = isDialect(target) ? dialectNames[target] : 'Invalid dialect';
    const server = client();
    const version = server?.initializeResult?.serverInfo?.version;
    const state = server?.state === State.Starting ? 'starting' : server?.isRunning() && server.initializeResult ? 'ready' : 'off';
    const where = matches.map(match => shown(match.root)).join('\n');
    const capabilities = server?.initializeResult?.capabilities;
    const missing = capabilities && [
      !capabilities.signatureHelpProvider && 'signature help',
      !capabilities.inlayHintProvider && 'inlay hints',
      !capabilities.semanticTokensProvider && 'semantic tokens',
      !capabilities.renameProvider && 'rename',
    ].filter(Boolean);
    item.text = `Pietto${version && /^[\w.+-]+$/.test(version) ? ' ' + version : ''} · ${scope} · ${dialect} · LSP ${state}`;
    item.tooltip = [where, 'Choose an interpreter, project root or SQL dialect.',
      missing?.length && `Unavailable on this server: ${missing.join(', ')}.`].filter(Boolean).join('\n');
    item.command = command;
    item.show();
  };
  const choose = async () => {
    const doc = vscode.window.activeTextEditor?.document;
    if (!vscode.workspace.isTrusted || doc?.languageId !== 'pietto') return;
    const choice = await vscode.window.showQuickPick([
      {label: 'Select Python interpreter', action: 'pietto.selectPython'},
      {label: 'Select explicit project root', action: 'pietto.selectProject'},
      {label: 'Choose SQL dialect', action: 'dialect'},
      {label: 'Restart language server', action: 'pietto.restart'},
    ], {title: 'Pietto environment'});
    if (!choice || !vscode.workspace.isTrusted) return;
    if (choice.action !== 'dialect') return vscode.commands.executeCommand(choice.action);
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    const dialect = await vscode.window.showQuickPick(dialects.map(value => ({
      label: dialectNames[value], value, description: value === 'duckdb' ? 'Project SQL only' : undefined,
    })), {title: folder ? `SQL dialect for ${folder.name}` : 'SQL dialect for your user settings'});
    if (dialect && vscode.workspace.isTrusted) {
      await vscode.workspace.getConfiguration('pietto', doc.uri).update('sqlDialect', dialect.value,
        folder ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Global);
    }
  };
  context.subscriptions.push(item, vscode.commands.registerCommand(command, choose),
    vscode.window.onDidChangeActiveTextEditor(refresh), vscode.workspace.onDidChangeConfiguration(refresh),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh), vscode.workspace.onDidGrantWorkspaceTrust(refresh));
  refresh();
  return {refresh, get text() { return item.text; }, get tooltip() { return item.tooltip; }};
}
