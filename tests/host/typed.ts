import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as vscode from 'vscode';
import {waitFor} from './common';

export async function typedEditor(uri: vscode.Uri) {
  const editor = await vscode.window.showTextDocument(uri);
  const doc = editor.document;
  const source = doc.getText();
  const at = (needle: string, offset = 0) => {
    const index = source.indexOf(needle);
    assert.notEqual(index, -1, needle);
    return doc.positionAt(index + offset);
  };
  const call = 'round(amount, ';
  const help = await vscode.commands.executeCommand<vscode.SignatureHelp>('vscode.executeSignatureHelpProvider', uri, at(call, call.length));
  assert.equal(help.activeParameter, 1);
  assert.match(help.signatures[help.activeSignature].label, /digits: Int/);
  const link = 'Belongs(entries, ';
  const relationship = await vscode.commands.executeCommand<vscode.SignatureHelp>('vscode.executeSignatureHelpProvider', uri, at(link, link.length));
  assert.equal(relationship.activeParameter, 1);
  assert.match(relationship.signatures[0].label, /p: Purchase/);

  const range = new vscode.Range(doc.positionAt(0), doc.positionAt(source.length));
  const hints = await vscode.commands.executeCommand<vscode.InlayHint[]>('vscode.executeInlayHintProvider', uri, range);
  const hint = (needle: string) => hints.find(item => item.position.isEqual(at(needle, needle.split(/[ =,]/)[0].length)))?.label;
  assert.equal(hint('gross ='), ': Decimal(12, 2)');
  assert.equal(hint('revenue ='), ': Decimal(31, 2)');
  assert.equal(hint('revenue, n'), ': Decimal(31, 2) · non-additive');

  const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend>('vscode.provideDocumentSemanticTokensLegend', uri);
  const tokens = async () => {
    const {data} = await vscode.commands.executeCommand<vscode.SemanticTokens>('vscode.provideDocumentSemanticTokens', uri);
    assert.equal(data.length % 5, 0);
    let line = 0;
    let col = 0;
    const words: string[] = [];
    for (let i = 0; i < data.length; i += 5) {
      line += data[i];
      col = (data[i] ? 0 : col) + data[i + 1];
      const token = doc.getText(new vscode.Range(line, col, line, col + data[i + 2]));
      words.push(`${token}:${legend.tokenTypes[data[i + 3]]}`);
    }
    return words;
  };
  const words = await tokens();
  for (const expected of ['FEE:piettoConstant', 'entries:piettoPath', 'bucket:piettoDimension', 'revenue:piettoMeasure']) {
    assert.ok(words.includes(expected), JSON.stringify(words));
  }
  const rename = await vscode.commands.executeCommand<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', uri, at('gross ='), 'rounded_amount');
  const edits = rename.get(uri);
  assert.equal(edits.length, 2);
  assert.ok(edits.every(edit => doc.getText(edit.range) === 'gross' && edit.newText === 'rounded_amount'));
  assert.equal(doc.getText(), source, 'Asking for an edit does not apply it.');

  const index = source.lastIndexOf('gross');
  const replace = new vscode.Range(doc.positionAt(index), doc.positionAt(index + 'gross'.length));
  try {
    assert.ok(await editor.edit(edit => edit.replace(replace, 'misspelled')));
    await waitFor('one unresolved identifier in the unsaved buffer', async () => (await tokens()).includes('misspelled:piettoUnresolved'));
  } finally {
    await vscode.commands.executeCommand('workbench.action.files.revert');
  }
  assert.equal(doc.getText(), source);
  assert.equal(readFileSync(uri.fsPath, 'utf8'), source);
  return {signatures: help.signatures.length, hints: hints.length, words, edits: edits.length};
}
