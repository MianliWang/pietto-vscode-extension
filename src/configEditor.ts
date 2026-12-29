import * as path from 'node:path';
import * as vscode from 'vscode';
import {configKeys, projectConfig} from './config';

// Work on the open text only. This also works without an interpreter or a TOML extension.
export function configEditor(): vscode.Disposable {
  const problems = vscode.languages.createDiagnosticCollection('pietto-config');
  const validate = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== 'file' || path.basename(document.uri.fsPath) !== 'pietto.toml') return;
    const result = projectConfig(document.getText());
    if (result.ok) {
      problems.delete(document.uri);
      return;
    }
    const line = Math.min(document.lineCount - 1, Math.max(0, result.line - 1));
    const column = Math.max(0, result.column - 1);
    const range = document.validateRange(new vscode.Range(line, column, line, Math.max(column + 1, document.lineAt(line).text.length)));
    const diagnostic = new vscode.Diagnostic(range, result.message, vscode.DiagnosticSeverity.Warning);
    diagnostic.source = 'Pietto configuration';
    problems.set(document.uri, [diagnostic]);
  };
  for (const document of vscode.workspace.textDocuments) validate(document);
  return vscode.Disposable.from(problems, vscode.workspace.onDidOpenTextDocument(validate),
    vscode.workspace.onDidChangeTextDocument(event => { if (event.contentChanges.length) validate(event.document); }),
    vscode.workspace.onDidCloseTextDocument(document => problems.delete(document.uri)),
    vscode.languages.registerCompletionItemProvider({scheme: 'file', pattern: '**/pietto.toml'}, {
      provideCompletionItems(document, position) {
        const before = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
        const line = document.lineAt(position.line).text;
        const prefix = line.slice(0, position.character);
        const header = /^\s*\[/.test(prefix);
        const start = prefix.search(header ? /\[/ : /\w+$/);
        const rest = line.slice(position.character);
        return configKeys(before).map(key => {
          const item = new vscode.CompletionItem(key, header ? vscode.CompletionItemKind.Module : vscode.CompletionItemKind.Property);
          const suffix = (header ? /^[\w.]*\]?/ : /^\w*/).exec(rest)?.[0].length;
          item.range = new vscode.Range(position.line, start < 0 ? position.character : start,
            position.line, position.character + (suffix ?? 0));
          if (header) {
            item.filterText = item.insertText = `[${key}]`;
          } else if (!/^\w*\s*=/.test(rest)) {
            const template = key === 'schema_version' ? '${1:2}' : key === 'include' || key === 'exclude' ? '["${1:models/*.pietto}"]' : '"${1}"';
            item.insertText = new vscode.SnippetString(`${key} = ${template}`);
          }
          return item;
        });
      },
    }, '[', '.'));
}
