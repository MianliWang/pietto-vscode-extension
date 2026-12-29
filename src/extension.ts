import * as vscode from 'vscode';
import * as path from 'node:path';
import {ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {CloseAction, ErrorHandler, InitializeParams, LanguageClient, State} from 'vscode-languageclient/node';
import {quickFixes, quickFixTitles} from './actions';
import {configEditor} from './configEditor';
import {debounce, Dialect, fromWsl, hasModels, isDialect, probe, program, projectsOf, resolveRoots, serverArguments, toWsl} from './launch';
import {ModelItem, Node, relationColumns} from './models';
import {emissionContract, projectFile, savedText} from './project';
import {migrationList, Review, reviewSql} from './review';
import {option, selectedContract, selectReview} from './reviewEditor';
import {choosePython} from './selectPython';
import {statusBar} from './status';
import {dialectNames, previewMigration, previewProjectSql, previewSql, showIfCurrent} from './preview';
import {shown} from './values';
import {fileTargets, Location, Problem, projectTargets, range, sourceLines} from './target';

// A scope of target diagnostics: a project root, or a Pietto file outside every root.
type Scope = {readonly kind: 'root' | 'file'; readonly path: string};
const keyOf = ({kind, path: scope}: Scope) => `${kind}:${scope}`;

let client: LanguageClient | undefined;
let server: ChildProcess | undefined;
let clientState: vscode.Disposable | undefined;
const watchers = new Map<string, vscode.FileSystemWatcher>();

const restartDelayMs = 500;

// vscode-languageclient 9 cannot send shutdown until initialize has returned.
// On a lost pipe it rejects the pending request, then forgets the start promise
// when closed() returns. Let the caller observe that rejection before cleanup.
class PiettoClient extends LanguageClient {
  private starting?: Promise<void>;

  protected override fillInitializeParams(params: InitializeParams) {
    super.fillInitializeParams(params);
    const tokens = params.capabilities.textDocument?.semanticTokens?.tokenTypes;
    if (tokens) tokens.push('piettoMeasure', 'piettoDimension', 'piettoPath', 'piettoConstant', 'piettoUnresolved');
  }

  override start() {
    return this.starting = super.start();
  }

  override stop(timeout?: number) {
    return this.state === State.Starting ? Promise.resolve() : super.stop(timeout);
  }

  override createDefaultErrorHandler(maxRestarts?: number): ErrorHandler {
    const running = super.createDefaultErrorHandler(maxRestarts);
    return {
      error: (...args) => running.error(...args),
      closed: async () => {
        if (this.state !== State.Starting) return running.closed();
        await this.starting?.catch(() => undefined);
        return {action: CloseAction.DoNotRestart, handled: true};
      },
    };
  }
}

function retainWatchers(roots: readonly string[]) {
  for (const [root, watcher] of watchers) {
    if (roots.includes(root)) continue;
    watcher.dispose();
    watchers.delete(root);
  }
}

async function stop(keepRoots: readonly string[] = []): Promise<void> {
  const [oldClient, oldServer] = [client, server];
  client = server = undefined;
  clientState?.dispose();
  clientState = undefined;
  retainWatchers(keepRoots);
  await oldClient?.dispose().catch(() => undefined); // A client that never started cannot shut down.
  oldServer?.kill();
}

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('Pietto');
  const notices: string[] = [];
  let pythonOverride: string | undefined;
  let languageActive = false;
  let queue = Promise.resolve();
  let previewEpoch = 0;
  let previewRequest = 0;
  const previews = new Map<string, string>();
  const summaries = new Map<string, string>();
  // The latest project preview: a change or save of a file in its root makes its result stale.
  let projectPreview: {readonly root: string; stale: boolean} | undefined;
  const configuredRoots = () => resolveRoots((vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
    .map(folder => [folder.uri.fsPath, vscode.workspace.getConfiguration('pietto', folder.uri).get('projectRoots')]));
  const status = statusBar(context, configuredRoots, () => client);
  const notify = (notice: string) => {
    notices.push(notice);
    output.appendLine(notice);
    void vscode.window.showErrorMessage(notice);
  };
  const interpreter = () => {
    const config = vscode.workspace.getConfiguration('pietto');
    const result = program(config.inspect('executablePath')?.globalValue,
      pythonOverride ?? config.get('pythonPath', 'python'), config.get('pythonArguments'));
    if (!result) notify('Pietto commands are off. Set pietto.executablePath to an absolute CLI path or leave it empty and set pietto.pythonPath to a Python executable.');
    return result;
  };
  const start = async () => {
    // An external edit can invalidate a preview during shutdown or the next
    // probe. Keep the watchers of roots that are still selected throughout.
    await stop(vscode.workspace.isTrusted ? configuredRoots() : []);
    status.refresh();
    if (!vscode.workspace.isTrusted) return retainWatchers([]);
    const runtime = interpreter();
    if (!runtime) return retainWatchers([]);
    const {binary, launcher, wsl} = runtime;
    const failure = await probe(binary, launcher);
    if (!vscode.workspace.isTrusted) return retainWatchers([]);
    if (failure !== undefined) {
      retainWatchers([]);
      const remedy = launcher === 'direct' ? 'Check pietto.executablePath in User Settings or clear it to use Python.'
        : 'Install pietto 0.1.10 or later in that Python environment, or run "Pietto: Select Python Interpreter", then "Pietto: Restart Language Server".';
      notify(`Pietto diagnostics are off: "${binary}" could not run "pietto lsp" (${failure}). ${remedy}`);
      return;
    }
    const roots = configuredRoots();
    // Also covers servers without didChangeWatchedFiles. The new client resends open
    // buffers including unsaved edits. A normal save already reached it through sync.
    retainWatchers(roots);
    for (const root of roots) {
      if (watchers.has(root)) continue;
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), '**/{*.pietto,pietto.toml,pietto-package.toml}'));
      const reload = (uri: vscode.Uri, changed = false) => {
        if (!vscode.workspace.isTrusted || !configuredRoots().includes(root)) return;
        if (projectPreview?.root === root) projectPreview.stale = true;
        refreshSavedRoot(root);
        const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
        // External saves of an open module update disk-backed views even
        // when VS Code keeps an unsaved buffer for the language server.
        if (changed && open?.languageId === 'pietto' && uri.path.endsWith('.pietto')) return;
        if (!open) {
          stopTargets(keyOf({kind: 'root', path: root}));
        }
        scheduled.schedule();
      };
      watcher.onDidCreate(reload);
      watcher.onDidChange(uri => reload(uri, true));
      watcher.onDidDelete(reload);
      watchers.set(root, watcher);
    }
    const next = new PiettoClient('pietto', 'Pietto', async () => {
      const child = spawn(binary, serverArguments(launcher), {windowsHide: true});
      await once(child, 'spawn');
      if (client !== next) { child.kill(); throw new Error('Pietto language client was replaced during startup.'); }
      return server = child;
    }, {
      documentSelector: [{scheme: 'file', language: 'pietto'}, {scheme: 'untitled', language: 'pietto'}],
      initializationOptions: {projectRoots: wsl ? roots.map(toWsl) : roots},
      diagnosticCollectionName: 'pietto',
      initializationFailedHandler: () => false,
      outputChannel: output,
      uriConverters: wsl ? {
        code2Protocol: uri => uri.scheme === 'file' ? vscode.Uri.file(toWsl(uri.fsPath)).toString() : uri.toString(),
        protocol2Code: value => {
          const uri = vscode.Uri.parse(value);
          const windowsPath = uri.scheme === 'file' ? fromWsl(uri.path) : undefined;
          return windowsPath ? vscode.Uri.file(windowsPath) : uri;
        },
      } : undefined,
    });
    client = next;
    // The client reports its own start failures. A server that never answers must not hold
    // back later restarts, which stop it.
    clientState = client.onDidChangeState(status.refresh);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([
      next.start().then(() => true, async () => { if (client === next) await stop(); return true; }),
      new Promise<false>(resolve => { timer = setTimeout(resolve, 30_000, false); }),
    ]);
    clearTimeout(timer);
    status.refresh();
    if (!answered) notify(`Pietto diagnostics are not running: "pietto lsp" from "${binary}" has not answered within 30 seconds. Run "Pietto: Restart Language Server" to replace it.`);
  };
  const restart = () => {
    if (!languageActive) void vscode.commands.executeCommand('setContext', 'pietto.activated', true);
    languageActive = true;
    scheduled.cancel();
    return (queue = queue.then(start).catch(error => output.appendLine(`Pietto language server: ${error}`)));
  };
  const scheduled = debounce(restartDelayMs, () => { if (languageActive) void restart(); });
  const unsavedIn = (root: string) => vscode.workspace.textDocuments.filter(item => item.isDirty && item.uri.scheme === 'file' && projectsOf(item.uri.fsPath, [root]).length);
  // One saved-project listing per root. A new generation stops the current reader, waits
  // for it to exit and drops its result, including any navigation commands it issued.
  interface Listing {nodes?: readonly Node[]; generation: number; source?: vscode.CancellationTokenSource; done: Promise<void>}
  const listings = new Map<string, Listing>();
  const destinations = new WeakMap<Node, {root: string; generation: number}>();
  const modelsChanged = new vscode.EventEmitter<void>();
  const drop = (listing: Listing | undefined) => {
    if (!listing) return;
    listing.generation++;
    listing.nodes = undefined;
    listing.source?.cancel();
  };
  const list = (root: string) => {
    const listing = listings.get(root) ?? {generation: 0, done: Promise.resolve()};
    listings.set(root, listing);
    drop(listing);
    if (!vscode.workspace.isTrusted || !languageActive || !modelsView.visible) return;
    const generation = listing.generation;
    const source = listing.source = new vscode.CancellationTokenSource();
    const runtime = interpreter();
    if (!runtime) return;
    const {binary, launcher, wsl} = runtime;
    listing.done = listing.done.then(async () => {
      await queue;
      if (source.token.isCancellationRequested) return;
      const nodes = await relationColumns(binary, launcher, wsl ? toWsl(root) : root, source.token,
        hasModels(client?.initializeResult?.serverInfo?.version));
      if (nodes && listing.generation === generation) {
        for (const model of nodes) {
          if (!model.declaration) continue;
          destinations.set(model, {root, generation});
          for (const child of model.children ?? []) if (child.declaration) destinations.set(child, {root, generation});
        }
        listing.nodes = nodes;
        modelsChanged.fire();
      }
    }).catch(error => output.appendLine(`Pietto Models: ${error}`));
  };
  const refreshModels = () => {
    // This refresh supersedes any queued saves, including roots just removed.
    scheduledModels.cancel();
    savedRoots.clear();
    for (const listing of listings.values()) drop(listing);
    for (const root of configuredRoots()) list(root);
    modelsChanged.fire();
  };
  // A saved module or pietto.toml drops the root's running result at once and lists it again
  // after the last save of a burst.
  const savedRoots = new Set<string>();
  const scheduledModels = debounce(restartDelayMs, () => {
    for (const root of savedRoots) list(root);
    savedRoots.clear();
  });
  const refreshSavedRoot = (root: string) => {
    const listing = listings.get(root);
    const hadNodes = listing?.nodes !== undefined;
    drop(listing);
    if (hadNodes) modelsChanged.fire();
    savedRoots.add(root);
    scheduledModels.schedule();
  };
  const savedModel = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== 'file' || (path.extname(document.uri.fsPath) !== '.pietto' && path.basename(document.uri.fsPath) !== 'pietto.toml')) return;
    for (const {root} of projectsOf(document.uri.fsPath, configuredRoots())) refreshSavedRoot(root);
  };
  // The roots with unsaved files, whose node says that it shows the saved files.
  let unsavedRoots = '';
  const markUnsaved = () => {
    const now = configuredRoots().filter(root => unsavedIn(root).length).join('\0');
    if (now !== unsavedRoots) { unsavedRoots = now; modelsChanged.fire(); }
  };
  const models: vscode.TreeDataProvider<ModelItem> = {
    onDidChangeTreeData: modelsChanged.event,
    getChildren: item => {
      if (!item) return vscode.workspace.isTrusted ? configuredRoots().map(root => ({root})) : [{label: 'Trust this workspace to list Pietto models.'}];
      if (!('root' in item)) return [...item.children ?? []];
      if (!listings.has(item.root)) list(item.root);
      return [...listings.get(item.root)?.nodes ?? [{label: 'Running pietto explain --project…'}]];
    },
    getTreeItem: item => 'root' in item
      ? Object.assign(new vscode.TreeItem(shown(item.root), vscode.TreeItemCollapsibleState.Expanded), {description: unsavedIn(item.root).length ? 'shows the saved files' : undefined})
      : Object.assign(new vscode.TreeItem(item.label, item.children?.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None), {
        description: item.description,
        command: destinations.has(item) ? {command: 'pietto._openDeclaration', title: 'Open declaration', arguments: [item]} : undefined,
      }),
  };
  const openDeclaration = async (item: Node) => {
    const target = destinations.get(item);
    if (!target || !item.declaration) return;
    const {root, generation} = target;
    const {path: module, location, name} = item.declaration;
    const current = () => vscode.workspace.isTrusted && configuredRoots().includes(root) &&
      listings.get(root)?.generation === generation && !unsavedIn(root).length;
    const stale = () => void vscode.window.showInformationMessage('Save the project files and refresh Pietto Models before navigating.');
    if (!current()) return stale();
    const file = await projectFile(root, module);
    if (!file || !current()) return stale();
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file)).then(value => value, () => undefined);
    if (!document || !current() || document.isDirty) return stale();
    const selection = new vscode.Range(...range(sourceLines(document.getText()), location));
    if (document.getText(selection) !== name) return stale();
    await vscode.window.showTextDocument(document, {selection});
  };
  const modelsView = vscode.window.createTreeView('pietto.models', {treeDataProvider: models});
  const previewProviders = ['pietto-sql-preview', 'pietto-migration-preview'].map(scheme => vscode.workspace.registerTextDocumentContentProvider(scheme, {
    provideTextDocumentContent: uri => previews.get(uri.toString()),
  }));
  const currentPreview = (document: vscode.TextDocument, version: number, epoch: number, request: number) =>
    vscode.workspace.isTrusted && previewEpoch === epoch
    && previewRequest === request
    && document.version === version
    && !document.isDirty
    && vscode.workspace.textDocuments.includes(document);
  // A read-only document; its name gives the language: .sql for SQL, .txt for a refusal report.
  const openPreview = async (name: string, text: string, current: () => boolean, request: number, summary?: string, beside = false) => {
    const uri = vscode.Uri.from({scheme: 'pietto-sql-preview', path: `/${name}`, query: String(request)});
    previews.set(uri.toString(), text);
    if (summary) summaries.set(uri.toString(), summary);
    if (!await showIfCurrent(
      () => vscode.workspace.openTextDocument(uri),
      current,
      preview => vscode.window.showTextDocument(preview, beside ? {preview: true, viewColumn: vscode.ViewColumn.Beside, preserveFocus: true} : {preview: true}),
    )) {
      previews.delete(uri.toString());
      summaries.delete(uri.toString());
    }
  };
  const inspectPreview = async () => {
    const document = vscode.window.activeTextEditor?.document;
    const summary = document && summaries.get(document.uri.toString());
    if (!document || !summary || !vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage('Open a verified project SQL preview that has compiler metadata first.');
      return;
    }
    const current = () => vscode.workspace.isTrusted && summaries.get(document.uri.toString()) === summary;
    await openPreview(`${path.basename(document.uri.path)}.details.txt`, summary, current, Number(document.uri.query));
  };
  // The saved, unchanged Pietto file of the active editor; otherwise the reason goes to the user.
  const savedPietto = (what: string, json = false) => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showInformationMessage('Trust this workspace before previewing Pietto SQL.'); return undefined; }
    const document = vscode.window.activeTextEditor?.document;
    if (!document || document.uri.scheme !== 'file' || (json ? !/\.json$/i.test(document.uri.fsPath) : document.languageId !== 'pietto')) {
      void vscode.window.showInformationMessage(`Open a saved ${json ? 'request JSON' : 'Pietto'} file before previewing ${what}.`);
      return undefined;
    }
    if (document.isDirty) { void vscode.window.showInformationMessage(`Save this file before previewing ${what}.`); return undefined; }
    return document;
  };
  const dialectOf = (document: vscode.TextDocument, options: unknown): Dialect | undefined => {
    const argument = option(options, 'dialect');
    const dialect = argument === undefined ? vscode.workspace.getConfiguration('pietto', document.uri).get('sqlDialect', 'postgres') : argument;
    if (isDialect(dialect)) return dialect;
    const setting = argument === undefined ? 'pietto.sqlDialect' : 'The dialect argument';
    void vscode.window.showErrorMessage(`${setting} must be postgres, mysql, duckdb or sqlite.`);
    return undefined;
  };
  const preview = async (fixed: Dialect | undefined, options: unknown) => {
    const document = savedPietto(fixed ? `${dialectNames[fixed]} SQL` : 'SQL');
    const dialect = document && (fixed ?? dialectOf(document, options));
    if (!document || !dialect) return;
    const name = dialectNames[dialect];
    const runtime = interpreter();
    if (!runtime) return;
    const {binary, launcher, wsl} = runtime;
    const source = wsl ? toWsl(document.uri.fsPath) : document.uri.fsPath;
    const version = document.version;
    const epoch = previewEpoch;
    const request = ++previewRequest;
    const current = () => currentPreview(document, version, epoch, request);
    const result = await vscode.window.withProgress({location: vscode.ProgressLocation.Notification, title: `Pietto: Previewing ${name} SQL`, cancellable: true}, (_, token) => previewSql(binary, launcher, source, dialect, token));
    if (result.status === 'cancelled' || !current()) return;
    if (result.status === 'failed' || result.status === 'refused') { void vscode.window.showErrorMessage(result.message); return; }
    if (!result.artifacts.length) { void vscode.window.showInformationMessage(`Pietto emitted no ${name} SQL for this file.`); return; }
    let ordinal = 0;
    if (result.artifacts.length > 1) {
      const selected = await vscode.window.showQuickPick(result.artifacts.map((artifact, index) => ({label: `${index + 1}. ${artifact.kind} ${artifact.name}`, description: `${artifact.sql.length} characters`, index})), {title: `Choose ${name} SQL artifact`});
      if (!selected || !current()) return;
      ordinal = selected.index;
    }
    if (current()) await openPreview(`${path.basename(document.uri.fsPath)}.${ordinal + 1}.${dialect}.sql`, result.artifacts[ordinal].sql, current, request);
  };
  // Capture identity before opening a picker or resolving a contract. Every
  // intervening edit or save invalidates the result, including edit-then-undo.
  const beginReview = (document: vscode.TextDocument, required: boolean) => {
    const projects = projectsOf(document.uri.fsPath, configuredRoots());
    if (!projects.length && required) { void vscode.window.showInformationMessage('This file is not inside a project root of pietto.projectRoots. Run "Pietto: Select Explicit Project Root" first.'); return; }
    if (projects.length > 1) { void vscode.window.showErrorMessage(`This file belongs to two project roots: ${projects[0].root} and ${projects[1].root}. Keep one of them in projectRoots.`); return; }
    const project = projects.at(0);
    const unsaved = () => project ? unsavedIn(project.root) : [];
    if (project && unsaved().length) {
      void vscode.window.showInformationMessage(`Save the changed files of the project ${project.root} before previewing: ${unsaved().map(item => path.relative(project.root, item.uri.fsPath)).join(', ')}.`);
      return;
    }
    const version = document.version;
    const epoch = previewEpoch;
    const request = ++previewRequest;
    const pending = projectPreview = project && {root: project.root, stale: false};
    const current = () => currentPreview(document, version, epoch, request) && !pending?.stale && !unsaved().length;
    return {project, current, request};
  };
  const previewProject = async (options: unknown) => {
    const document = savedPietto('project SQL');
    const dialect = document && dialectOf(document, options);
    if (!document || !dialect) return;
    const session = beginReview(document, true);
    if (!session?.project) return;
    const {project: {root, module}, current, request} = session;
    const name = dialectNames[dialect];
    const runtime = interpreter();
    if (!runtime) return;
    const {binary, launcher, wsl} = runtime;
    const contract = await selectedContract(document, root, dialect, options, current);
    if (!contract || !current()) return;
    const result = await vscode.window.withProgress({location: vscode.ProgressLocation.Notification, title: `Pietto: Previewing project ${name} SQL`, cancellable: true},
      (_, token) => previewProjectSql(binary, launcher, {root: wsl ? toWsl(root) : root, module, dialect, contract}, token));
    if (result.status === 'cancelled' || !current()) return;
    if (result.status === 'failed' || result.status === 'refused') { void vscode.window.showErrorMessage(result.message); return; }
    const file = path.basename(document.uri.fsPath);
    if (result.status === 'blocked') { await openPreview(`${file}.${dialect}.blocked.txt`, result.report, current, request); return; }
    if (!result.items.length) { void vscode.window.showInformationMessage(`Pietto emitted no ${name} SQL for this module.`); return; }
    let index = 0;
    if (result.items.length > 1) {
      const selected = await vscode.window.showQuickPick(result.items.map((item, ordinal) => ({label: `${ordinal + 1}. ${item.kind} ${item.name}`, description: item.status, index: ordinal})), {title: `Choose ${name} SQL of ${module}`});
      if (!selected || !current()) return;
      index = selected.index;
    }
    const item = result.items[index];
    const suffix = item.status === 'VERIFIED' ? 'sql' : `${item.status.toLowerCase().replace('_', '-')}.txt`;
    if (current()) await openPreview(`${file}.${item.kind}.${item.name}.${dialect}.${suffix}`, item.text, current, request, item.summary);
  };
  const review = async (kind: Review['kind'] | 'migration', options?: unknown) => {
    const document = savedPietto(kind, kind === 'request');
    if (!document) return;
    const session = beginReview(document, kind === 'request' || kind === 'advice');
    if (!session) return;
    const {current, request, project} = session;
    const runtime = interpreter();
    if (!runtime) return;
    const {binary, launcher, wsl} = runtime;
    const progress = {location: vscode.ProgressLocation.Notification, title: `Pietto: Reviewing ${kind}`, cancellable: true};
    let result;
    let suffix: string = kind;
    if (kind === 'migration') {
      const release = option(options, 'since');
      const since = release === undefined ? await vscode.window.showInputBox({
        title: 'Pietto source release', value: '0.2.8', prompt: 'List affected expressions in this saved file or explicit project. Nothing is changed.',
      }) : release;
      if (since === undefined || !current()) return;
      if (typeof since !== 'string') { void vscode.window.showErrorMessage('Give the source release as a string.'); return; }
      const source = project?.root ?? document.uri.fsPath;
      const mapped = wsl ? toWsl(source) : source;
      result = await vscode.window.withProgress(progress, (_, token) => migrationList(binary, launcher, project ? {root: mapped} : {file: mapped}, since, token));
    } else {
      const dialect = dialectOf(document, options);
      if (!dialect) return;
      const selected = await selectReview(document, kind, dialect, options, project, wsl, current);
      if (!selected || !current()) return;
      suffix += `.${dialect}`;
      result = await vscode.window.withProgress(progress, (_, token) => reviewSql(binary, launcher, selected, token));
    }
    if (!current() || result.status === 'cancelled') return;
    if (result.status !== 'ready') { void vscode.window.showErrorMessage(result.message); return; }
    if (!result.items.length) { void vscode.window.showInformationMessage('Pietto reported no checks for this selection.'); return; }
    let index = 0;
    if (result.items.length > 1) {
      const selected = await vscode.window.showQuickPick(result.items.map(({label}, index) => ({label, index})), {title: 'Select check SQL'});
      if (!selected || !current()) return;
      index = selected.index;
      suffix += `.${index + 1}`;
    }
    const item = result.items[index];
    const name = `${path.basename(document.uri.fsPath)}.${suffix}.${item.sql ? 'sql' : 'txt'}`;
    if (item.summary) await openPreview(`${name}.details.txt`, item.summary, current, request, undefined, true);
    if (current()) await openPreview(name, item.text, current, request, item.summary);
  };
  const staleProject = (document: vscode.TextDocument) => {
    if (projectPreview && document.uri.scheme === 'file' && projectsOf(document.uri.fsPath, [projectPreview.root]).length) projectPreview.stale = true;
  };
  // Target diagnostics (pietto.targetDiagnostics): emit-sql of a scope's saved files after a
  // save, as Warnings in their own collection. An edit of a file of the scope clears them, and
  // a run that a later save replaces or an edit makes stale shows nothing.
  const targets = vscode.languages.createDiagnosticCollection('pietto-target');
  const targetResults = new Map<string, Map<string, vscode.Diagnostic[]>>();
  const targetRuns = new Map<string, vscode.CancellationTokenSource>();
  const targetTimers = new Map<string, {schedule(): void; cancel(): void}>();
  // An edit invalidates an in-flight disk result even while resolving a contract.
  const scopesOf = (document: vscode.TextDocument): Scope[] => {
    if (document.uri.scheme !== 'file') return [];
    const projects = projectsOf(document.uri.fsPath, configuredRoots());
    if (!projects.length) return document.languageId === 'pietto' ? [{kind: 'file', path: document.uri.fsPath}] : [];
    return projects.map(({root}) => ({kind: 'root', path: root}));
  };
  // Each file shows the results of every scope that names it, in scope order.
  const publishTargets = (key: string, found = new Map<string, vscode.Diagnostic[]>()) => {
    const uris = new Set([...targetResults.get(key)?.keys() ?? [], ...found.keys()]);
    if (found.size) targetResults.set(key, found);
    else targetResults.delete(key);
    for (const uri of uris) targets.set(vscode.Uri.parse(uri), [...targetResults.values()].flatMap(result => result.get(uri) ?? []));
  };
  const stopTargets = (key: string) => {
    targetTimers.get(key)?.cancel();
    targetRuns.get(key)?.cancel();
    targetRuns.delete(key);
    publishTargets(key);
  };
  const clearTargets = () => {
    for (const key of new Set([...targetResults.keys(), ...targetRuns.keys(), ...targetTimers.keys()])) stopTargets(key);
  };
  const runTarget = async (scope: Scope, key: string) => {
    targetRuns.get(key)?.cancel();
    const config = vscode.workspace.getConfiguration('pietto', vscode.Uri.file(scope.kind === 'root' ? path.join(scope.path, 'pietto.toml') : scope.path));
    const dialect = config.get('sqlDialect', 'postgres');
    // emit-sql reads the disk, so a scope with an unsaved file gets no result.
    const unsaved = vscode.workspace.textDocuments.some(document => document.isDirty && scopesOf(document).some(other => keyOf(other) === key));
    if (!vscode.workspace.isTrusted || config.get('targetDiagnostics') !== true || !isDialect(dialect) || unsaved) { stopTargets(key); return; }
    const run = new vscode.CancellationTokenSource();
    const runtime = interpreter();
    if (!runtime) { stopTargets(key); return; }
    targetRuns.set(key, run);
    const current = () => vscode.workspace.isTrusted && targetRuns.get(key) === run;
    const {binary, launcher, wsl} = runtime;
    const source = wsl ? toWsl(scope.path) : scope.path;
    let result;
    if (scope.kind === 'root') {
      const choice = await emissionContract(scope.path, dialect, config.get('emissionContract'));
      if (!current()) return;
      if (choice.status === 'missing') { stopTargets(key); return; }
      result = choice.status === 'ready'
        ? await projectTargets(binary, launcher, {root: source, dialect, contract: choice.contract}, run.token)
        : {status: 'failed' as const, message: choice.message};
    } else {
      result = await fileTargets(binary, launcher, source, dialect, run.token);
    }
    if (result.status === 'cancelled' || !current()) return;
    // A run that fails, or output this extension cannot read, gives one entry and no partial result.
    const problems: Problem[] = result.status === 'ready' ? result.problems : [{path: null, location: null, message: result.message, related: []}];
    const fileOf = (relative: string | null) => scope.kind === 'file' ? scope.path : path.join(scope.path, ...(relative ?? 'pietto.toml').split('/'));
    const lines = new Map<string, string[]>();
    for (const relative of new Set(problems.flatMap(problem => [problem.path, ...problem.related.map(item => item.path)]))) {
      if (!current()) return;
      const text = scope.kind === 'root' ? await savedText(scope.path, relative ?? 'pietto.toml')
        : await readFile(scope.path, 'utf8').catch(() => '');
      lines.set(fileOf(relative), sourceLines(text ?? ''));
    }
    if (!current()) return;
    const at = (relative: string | null, location: Location | null) => {
      const file = fileOf(relative);
      return new vscode.Location(vscode.Uri.file(file), new vscode.Range(...range(lines.get(file)!, location)));
    };
    const found = new Map<string, vscode.Diagnostic[]>();
    for (const problem of problems) {
      const {uri, range: span} = at(problem.path, problem.location);
      const diagnostic = new vscode.Diagnostic(span, problem.message, vscode.DiagnosticSeverity.Warning);
      diagnostic.source = `pietto emit-sql (${dialect})`;
      diagnostic.code = problem.code;
      if (problem.related.length) diagnostic.relatedInformation = problem.related.map(item => new vscode.DiagnosticRelatedInformation(at(item.path, item.location), 'Related location'));
      found.set(uri.toString(), [...found.get(uri.toString()) ?? [], diagnostic]);
    }
    targetRuns.delete(key);
    publishTargets(key, found);
  };
  const scheduleTargets = async (document: vscode.TextDocument) => {
    if (!vscode.workspace.isTrusted) return;
    const epoch = previewEpoch;
    const version = document.version;
    for (const scope of scopesOf(document)) {
      if (scope.kind === 'root' && document.languageId !== 'pietto') {
        const [{module}] = projectsOf(document.uri.fsPath, [scope.path]);
        if (module !== 'pietto.toml') {
          const config = vscode.workspace.getConfiguration('pietto', vscode.Uri.file(scope.path));
          const dialect = config.get('sqlDialect');
          if (config.get('targetDiagnostics') !== true || !isDialect(dialect)) continue;
          const choice = await emissionContract(scope.path, dialect, config.get('emissionContract'));
          if (choice.status !== 'ready' || choice.contract !== module) continue;
        }
      }
      if (previewEpoch !== epoch || document.version !== version || document.isDirty || !vscode.workspace.isTrusted) return;
      const key = keyOf(scope);
      const timer = targetTimers.get(key) ?? debounce(restartDelayMs, () => void runTarget(scope, key));
      targetTimers.set(key, timer);
      timer.schedule();
    }
  };
  // The PIE-P1000 quick fix: `pietto migrate FILE` of the saved file, shown beside it in a
  // diff editor whose migrated side is a read-only virtual document. Nothing is written.
  const migration = async (target?: vscode.Uri) => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showInformationMessage('Trust this workspace before previewing a Pietto migration.'); return; }
    const uri = target ?? vscode.window.activeTextEditor?.document.uri;
    const document = uri && vscode.workspace.textDocuments.find(item => item.uri.toString() === uri.toString());
    if (!document || document.languageId !== 'pietto' || document.uri.scheme !== 'file') { void vscode.window.showInformationMessage('Open a saved Pietto file before previewing its migration.'); return; }
    if (document.isDirty) { void vscode.window.showInformationMessage('Save this Pietto file before previewing its migration.'); return; }
    const runtime = interpreter();
    if (!runtime) return;
    const {binary, launcher, wsl} = runtime;
    const source = wsl ? toWsl(document.uri.fsPath) : document.uri.fsPath;
    const version = document.version;
    const epoch = previewEpoch;
    const request = ++previewRequest;
    const result = await vscode.window.withProgress({location: vscode.ProgressLocation.Notification, title: 'Pietto: Previewing migration', cancellable: true}, (_, token) => previewMigration(binary, launcher, source, token));
    if (result.status === 'cancelled' || !currentPreview(document, version, epoch, request)) return;
    if (result.status !== 'ready') { void vscode.window.showErrorMessage(result.message); return; }
    const name = path.basename(document.uri.fsPath);
    const migrated = vscode.Uri.from({scheme: 'pietto-migration-preview', path: `/${name}`, query: String(request)});
    // migrate keeps a leading BOM, which VS Code leaves out of the file's own side.
    previews.set(migrated.toString(), result.source.replace(/^\uFEFF/, ''));
    if (!await showIfCurrent(
      () => vscode.workspace.openTextDocument(migrated),
      () => currentPreview(document, version, epoch, request),
      () => vscode.commands.executeCommand('vscode.diff', document.uri, migrated, `${name} ↔ pietto migrate (preview)`, {preview: true}),
    )) previews.delete(migrated.toString());
  };
  context.subscriptions.push(output, configEditor(), ...previewProviders, {dispose: scheduled.cancel}, modelsView, modelsChanged, {dispose: scheduledModels.cancel},
    {dispose: () => { for (const listing of listings.values()) drop(listing); }},
    modelsView.onDidChangeVisibility(event => { if (event.visible) refreshModels(); }),
    targets, {dispose: () => {
      for (const timer of targetTimers.values()) timer.cancel();
      for (const run of targetRuns.values()) run.cancel();
    }},
    vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === 'pietto-sql-preview' || document.uri.scheme === 'pietto-migration-preview') previews.delete(document.uri.toString());
      summaries.delete(document.uri.toString());
      markUnsaved();
      // pietto lsp checks a file outside every root only while it is open.
      for (const scope of scopesOf(document)) if (scope.kind === 'file') stopTargets(keyOf(scope));
    }),
    vscode.workspace.onDidChangeTextDocument(event => {
      staleProject(event.document);
      markUnsaved();
      if (event.contentChanges.length) for (const scope of scopesOf(event.document)) stopTargets(keyOf(scope));
    }),
    vscode.workspace.onDidSaveTextDocument(document => {
      staleProject(document);
      savedModel(document);
      markUnsaved();
      void scheduleTargets(document);
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('pietto')) { previewEpoch++; scheduled.schedule(); refreshModels(); clearTargets(); }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { previewEpoch++; clearTargets(); if (languageActive) void restart(); refreshModels(); }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => { if (languageActive) void restart(); refreshModels(); }),
    vscode.languages.registerCodeActionsProvider({scheme: 'file', language: 'pietto'}, {
      provideCodeActions: (document, _range, actionContext) => quickFixes(actionContext.diagnostics, vscode.DiagnosticSeverity.Warning).map(([fix, diagnostics]) => {
        const action = new vscode.CodeAction(quickFixTitles[fix], vscode.CodeActionKind.QuickFix);
        action.diagnostics = diagnostics;
        action.command = fix === 'selectProjectRoot'
          ? {command: 'pietto.selectProject', title: action.title}
          : {command: 'pietto.previewMigration', title: action.title, arguments: [document.uri]};
        return action;
      }),
    }, {providedCodeActionKinds: [vscode.CodeActionKind.QuickFix]}),
    vscode.commands.registerCommand('pietto.restart', restart),
    vscode.commands.registerCommand('pietto.refreshModels', refreshModels),
    vscode.commands.registerCommand('pietto._openDeclaration', openDeclaration),
    vscode.commands.registerCommand('pietto.previewPostgresSql', () => preview('postgres', undefined)),
    vscode.commands.registerCommand('pietto.previewSql', (options?: unknown) => preview(undefined, options)),
    vscode.commands.registerCommand('pietto.previewProjectSql', (options?: unknown) => previewProject(options)),
    vscode.commands.registerCommand('pietto.inspectSqlPreview', inspectPreview),
    vscode.commands.registerCommand('pietto.previewRequestSql', options => review('request', options)),
    vscode.commands.registerCommand('pietto.previewChangeSql', options => review('change', options)),
    vscode.commands.registerCommand('pietto.previewCheckSql', options => review('check', options)),
    vscode.commands.registerCommand('pietto.previewIndexAdvice', options => review('advice', options)),
    vscode.commands.registerCommand('pietto.previewMigrationSince', options => review('migration', options)),
    vscode.commands.registerCommand('pietto.previewMigration', (target?: unknown) => {
      if (option(target, 'since') !== undefined) return review('migration', target);
      if (target === undefined || target instanceof vscode.Uri) return migration(target);
      void vscode.window.showErrorMessage('Give a document URI or a source release in the since argument.');
    }),
    vscode.commands.registerCommand('pietto.selectPython', async () => {
      const value = await choosePython(pythonOverride);
      if (!value || !vscode.workspace.isTrusted) return;
      if (vscode.workspace.workspaceFolders?.length) await vscode.workspace.getConfiguration('pietto').update('pythonPath', value, vscode.ConfigurationTarget.Workspace);
      else { pythonOverride = value; await restart(); }
    }),
    vscode.commands.registerCommand('pietto.selectProject', async (target?: vscode.Uri) => {
      const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
      let uri = target;
      if (!uri) {
        if (!folders.length) { await vscode.window.showInformationMessage('Open the folder that holds pietto.toml first.'); return; }
        const choice = await vscode.window.showQuickPick([...folders.map(folder => ({label: folder.name, description: folder.uri.fsPath, uri: folder.uri})),
          {label: 'Choose a subfolder…', description: 'Inside an open workspace folder', uri: undefined}], {title: 'Select Explicit Pietto Project Root', placeHolder: 'The folder that holds pietto.toml'});
        if (!choice) return;
        uri = choice.uri ?? (await vscode.window.showOpenDialog({canSelectFolders: true, canSelectFiles: false, canSelectMany: false, defaultUri: folders[0].uri}))?.[0];
        if (!uri) return;
      }
      const folder = uri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
      if (!folder) { await vscode.window.showErrorMessage('Choose a project root inside an open workspace folder.'); return; }
      const relative = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/') || '.';
      await vscode.workspace.getConfiguration('pietto', folder.uri).update('projectRoots', [relative], vscode.ConfigurationTarget.WorkspaceFolder);
    }),
    vscode.commands.registerCommand('pietto.clearProject', async () => {
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const config = vscode.workspace.getConfiguration('pietto', folder.uri);
        if (config.get<string[]>('projectRoots', []).length) await config.update('projectRoots', [], vscode.ConfigurationTarget.WorkspaceFolder);
      }
    }));
  // Opening a workspace containing pietto.toml enables local TOML help.
  // Leave the interpreter and project listings idle until a Pietto document opens.
  const onOpen = (document: vscode.TextDocument) => {
    if (document.languageId !== 'pietto' || languageActive) return;
    void restart();
  };
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(onOpen));
  for (const document of vscode.workspace.textDocuments) onOpen(document);
  return {get client() { return client; }, notices, models, status};
}

export function deactivate(): Promise<void> { return stop(); }
