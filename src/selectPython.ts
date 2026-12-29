import * as vscode from 'vscode';
import {pythonCandidates, strings} from './launch';
import {shown} from './values';

// Only consult the public, already loaded environment list. Discovery and
// resolution can start an interpreter, so do neither when suggesting paths.
interface PythonEnvironment {id: string; path: string; executable?: {uri?: vscode.Uri}}
interface PythonApi {
  environments?: {
    getActiveEnvironmentPath(resource?: vscode.Uri): PythonEnvironment;
    readonly known: readonly PythonEnvironment[];
  };
}

function activePython(): string | undefined {
  const extension = vscode.extensions.getExtension<PythonApi>('ms-python.python');
  if (!extension?.isActive) return undefined;
  try {
    const api = extension.exports?.environments;
    if (!api) return undefined;
    const selected = api.getActiveEnvironmentPath(vscode.window.activeTextEditor?.document.uri);
    const uri = api.known.find(env => env.id === selected.id)?.executable?.uri;
    return uri ? (uri.scheme === 'file' ? uri.fsPath : undefined) : selected.path;
  } catch {
    return undefined;
  }
}

export async function choosePython(override: string | undefined): Promise<string | undefined> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showInformationMessage('Trust this workspace before selecting an interpreter for Pietto diagnostics.');
    return undefined;
  }
  const config = vscode.workspace.getConfiguration('pietto');
  if (config.inspect('executablePath')?.globalValue) {
    const settings = 'Open User Settings';
    if (await vscode.window.showInformationMessage('Clear pietto.executablePath to switch from the direct CLI to Python.', settings)) {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'pietto.executablePath');
    }
    return undefined;
  }
  const current = override ?? config.get<string>('pythonPath', 'python');
  const choices: {label: string; description: string; file?: string}[] = [];
  if (!strings(config.get('pythonArguments')).length) {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
      .map(folder => ({name: folder.name, root: folder.uri.fsPath}));
    for (const {file, folder} of await pythonCandidates(activePython(), folders)) {
      const label = folder === undefined ? 'Python extension selection' : `${shown(folder)} · .venv`;
      choices.push({label, description: shown(file), file});
    }
  }
  if (choices.length) {
    choices.push({label: 'Enter a path…', description: `Current: ${shown(current)}`});
    const picked = await vscode.window.showQuickPick(choices, {title: 'Pietto Python interpreter for this window', matchOnDescription: true});
    if (!picked || !vscode.workspace.isTrusted) return undefined;
    if (picked.file) {
      const action = 'Use Interpreter';
      const answer = await vscode.window.showWarningMessage('Run Pietto with this Python interpreter?', {
        modal: true, detail: `${shown(picked.file)}\nOnly choose an interpreter you trust. ${vscode.workspace.workspaceFolders?.length
          ? 'This sets pietto.pythonPath for the workspace.' : 'This choice lasts for this window.'}`,
      }, action);
      return answer === action ? picked.file : undefined;
    }
  }
  return vscode.window.showInputBox({title: 'Pietto Python Interpreter', prompt: 'Python executable that has pietto 0.1.10 or later installed', value: current});
}
