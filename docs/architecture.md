# Architecture

The extension is declarative language support plus one language client.

| Part | Owner | Needs Workspace Trust |
| --- | --- | --- |
| Highlighting | `syntaxes/pietto.tmLanguage.json` (TextMate) | no |
| Snippets | `snippets/pietto.json` | no |
| Comments, brackets, indentation, folding | `language-configuration.json` (folding is VS Code's indentation folding with `folding.offSide`) | no |
| Diagnostics | `pietto lsp`, through `vscode-languageclient` | yes |
| Hover, definition, document and workspace symbols, document links, formatting, completion (pietto 0.1.11) | Standard LSP from `pietto lsp`, through `vscode-languageclient`, for each capability the server announces | yes |
| Signature help, inlay hints, semantic tokens and rename | Optional providers from a server newer than the published 0.2.9 wheel | yes |
| Status and program selection | `src/status.ts` displays scope and server capabilities. `src/selectPython.ts` offers interpreter choices. | Locked status only in Restricted Mode |
| Configuration | Local JSON schemas and `src/configEditor.ts` on the open TOML buffer | no |
| Single-file SQL preview | `pietto emit-sql FILE --dialect {postgres,mysql,sqlite} --format json` | yes |
| Project SQL preview | `pietto emit-sql --project ROOT --all --module MODULE --dialect {postgres,mysql,duckdb,sqlite} --emission-contract FILE --format json` | yes |
| Requests, checks, changes, migration reports and index advice | `src/reviewEditor.ts` selects saved inputs. `src/review.ts` runs the compiler. `src/metadata.ts` validates the accompanying report. | yes |
| Pietto Models view | `src/models.ts` reads relation columns with `explain` and the model catalog with `describe` on Pietto 0.2.9 or later | yes |
| Target diagnostics (opt-in) | `src/target.ts` uses the same commands as SQL preview after a save, across all modules for a project | yes |
| Quick fixes | `src/actions.ts` on the public diagnostic codes `PIE-S2708` and `PIE-P1000`; the migration preview runs `pietto migrate FILE` | yes |

## Grammar and snippets

`syntaxes/pietto.tmLanguage.json` (scope `source.pietto`) follows Pietto's
`grammar/Pietto.g4`. Each top-level declaration is a block that lasts while
its lines are indented, so field rules apply only in shapes and clause rules
only in relation bodies. Pietto lets most keywords be names, so a clause word
is a keyword only where its clause follows on the same line, and frame words
only together with their bound; retired header lines (`pietto 0.9`, `mode`,
`dialect`, `encoding`) get no keyword scope. The grammar is the source of
truth; `tests/sync_language.py` only writes test fixtures from extracted
Pietto trees: `tests/fixtures/language.json` (the `Pietto.g4` keywords, the
names they may spell, contextual words from the native parser and built-in
names from `grammar/vocabulary.json`) and `tests/fixtures/corpus.json` (the
`pietto` code blocks of Pietto's docs and its examples, with the keyword roles
and literal spans from Pietto's own lexer and parser). The tests hold the
grammar's word lists equal to that snapshot and every corpus keyword, name,
string, number and comment to its scope. One built-in call is outside the
catalogs and has its own rule: `unnest(`, as in an Unnest let
`let o = unnest(p.field)`. The snippets use the canonical forms
of Pietto's `docs/style.md`; each must pass `pietto check` and
`pietto fmt --check` (run with `PIETTO_TEST_PYTHON`).

## Language client

`src/extension.ts` creates one `LanguageClient` per window with the official
`vscode-languageclient` package, pinned to **9.0.1**, whose `engines.vscode`
(`^1.82.0`) accepts this extension's `^1.90.0`. It ships in the VSIX with its
dependencies (`vscode-languageserver-protocol` 3.17.5, `vscode-jsonrpc` 8.2.0,
`vscode-languageserver-types` 3.17.5, `semver`, `minimatch`); none has an
install script. The other runtime dependency, `smol-toml`, parses the local
project configuration. Loading TOML help starts no interpreter.

The interpreter picker consults the active Python extension's
[environment list](https://github.com/microsoft/vscode-python/blob/main/src/client/api/types.ts)
without activating it or resolving an environment. It checks for files at
the selected path and local `.venv` paths. Suggestions require confirmation.
Only an absolute `pietto.executablePath` in the user's machine settings
selects a direct executable. This setting applies to every compiler call,
including the server probe. It replaces the entire Python launcher.

- Transport: stdio. The extension spawns the server itself, without a shell
  and with `windowsHide`, and hands the process to the client.
- Command: `pietto.pythonPath`, then `pietto.pythonArguments`, then
  `-I -c "import sys; from pietto.cli import main; sys.exit(main(['lsp']))"`.
  `pietto.cli:main` is the target of Pietto's `pietto` console script; Pietto
  has no `python -m pietto`. `-I` keeps the working directory, user
  site-packages and `PYTHON*` variables out of the import path. The script has
  no double quote, `$`, backtick or backslash, so it survives a `wsl.exe --`
  launcher that passes it to a shell.
- Documents: `file` and `untitled` documents with language `pietto`, full
  sync, as `pietto lsp` requires. Diagnostics go to the `pietto` collection
  with the server's `code`, `message`, `range` and `severity`.
- Initialization: `{"projectRoots": [...]}`. Each workspace folder's
  `pietto.projectRoots` entries resolve against that folder; duplicates are
  dropped (the server refuses them), and the first spelling is kept.
- Restarts: a change of any `pietto.*` setting (`pietto.pythonPath`,
  `pietto.pythonArguments`, `pietto.projectRoots`, and also the preview
  settings `pietto.sqlDialect` and `pietto.emissionContract` and
  `pietto.targetDiagnostics`), a
  `pietto.toml`, `pietto-package.toml` or source file created, changed or deleted under a selected root, a change
  of workspace folders, granting trust, and **Pietto: Restart Language
  Server** stop the client and
  start a new one. Settings and watcher events are debounced. One
  restart runs 500 ms after the last of a burst. For open source buffers,
  ordinary edits use document sync. On restart the client sends the current
  open buffers again, including dirty ones. The other triggers run
  at once and drop a pending one. Restarts run one at a time, and each waits
  at most 30 s for the server to answer `initialize`, so a server that never
  answers cannot hold back the next restart. Stopping sends `shutdown` and
  `exit`, then kills the process if it is still there.
- Settings are read defensively: a list setting that holds anything but a list
  counts as empty, and only its strings are used.

## Failure handling

Before each start the extension runs `pietto lsp --help` through the same
command, with a 60 s limit. It exits 0 only where the `lsp` subcommand exists.
Otherwise the extension shows one error message with the last line of the
interpreter's error output (decoded as UTF-16LE when it holds NUL bytes, as
the errors of `wsl.exe` do), or with Node's error when the interpreter cannot
be started at all, such as an empty `pietto.pythonPath`, and starts nothing;
the next attempt is the next restart trigger. This avoids the client's crash
loop and its generic "couldn't create connection" messages for the common
cases: no interpreter, no pietto, a pietto older than 0.1.10. A server that
has not answered `initialize` 30 s after it starts gets one error message as
well and is replaced by the next restart. A server that exits after a
successful start is restarted by the client's default handler, at most four
times in three minutes.

After a successful probe the extension watches each explicit root,
including roots outside workspace folders. It observes Pietto source,
project configuration and package manifests. The language client handles
edits to open modules. Other events invalidate saved results and schedule a
debounced restart. The replacement client synchronizes all open buffers,
including on servers without watched-file notifications. A root that stays
selected keeps its watcher through shutdown and the next probe. This lets a
disk change invalidate a pending preview while the server is restarting.
Dropping a root releases its watcher. A failed probe or deactivation
releases all watchers.

## Language server features

`vscode-languageclient` 9.0.1 registers a standard LSP feature for each
capability that the `initialize` result of `pietto lsp` announces, for the
existing `pietto` document selector. pietto 0.1.10 announces only document
synchronization (and the `utf-16` position encoding), so it gives
diagnostics alone. pietto 0.1.11 also announces
`completionProvider`, `hoverProvider`, `definitionProvider`,
`documentSymbolProvider`, `documentFormattingProvider`,
`workspaceSymbolProvider` and `documentLinkProvider`. Later servers add
features such as scoped completion, references and code actions. The
[Pietto 0.2.9 editor guide](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/editor-lsp.md)
describes which features can use earlier facts during an edit.

The status bar reads the server's negotiated capabilities. The language
client registers signature, inlay, semantic token and rename providers
only when offered. Its initialization includes the five Pietto token types
in `package.json`. The [semantic token scopes](https://code.visualstudio.com/api/language-extensions/semantic-highlight-guide)
provide mappings for themes. The client never approximates symbol bindings
by text search. The server proposes edits, the editor applies them, and
ordinary document synchronization reports the resulting buffers.

`editor.formatOnSave` keeps VS Code's default, off: turning it on for every
user would rewrite their files on save, and the `fmt` layout may still change
before Pietto freezes its formats. The README shows the `[pietto]` setting
that turns it on.

## SQL preview

The SQL preview commands accept only a saved, unchanged file document.
They pass the public `emit-sql` command and paths as individual arguments
to the chosen program. On Windows
with a `wsl.exe` launcher, the file and root paths use the existing `/mnt`
conversion. The dialect is a command argument `{"dialect": ...}`, else the
resource setting `pietto.sqlDialect` (`postgres`, `mysql`, `sqlite` or
project-only `duckdb`). **Pietto:
Preview PostgreSQL SQL (Single File)** fixes it to `postgres`. An unexpected
stderr stream, invalid JSON, a response other than the expected one, timeout,
cancellation, document edit or close, `pietto.*` setting change, or a
superseding preview opens no result. An interpreter that cannot be started at
all gives an error message with Node's cause. Parsers read only the fields
they show and ignore the others, so an additive Pietto field changes nothing;
an unknown `schema_version` or `format` is refused.

Single file: `emit-sql FILE --dialect DIALECT --format json` (CLI JSON v1).
The response must be a v1 `emit-sql` envelope of that dialect for that exact
input path. Multiple artifacts are offered in compiler order.

Project: `emit-sql --project=ROOT --all --module=MODULE --dialect=DIALECT
--emission-contract=CONTRACT --format=json`, the documented batch form
narrowed to the active module. Each value is joined to its option with `=`, so
a path that starts with `-` stays a value. `ROOT` is the one entry of
`pietto.projectRoots` that contains the file (none or two are refused before
Pietto runs), `MODULE` the file's root-relative path with `/` separators, and
`CONTRACT` the argument `{"emissionContract": ...}`, else the resource setting
`pietto.emissionContract`, else the saved `[contract.<dialect>].emission_contract`
in this root's `pietto.toml`. An invalid override stops selection. The extension
passes only a normalized relative path. Pietto opens the contract under its
pinned-root rules. Pietto compiles the project from disk, so any unsaved file
of the root refuses the preview, and a change or save of one while Pietto runs
makes the result stale. The response must be a `pietto.sql-emission.batch.v1`
document whose exit code is the one its status documents (0, 1 or 2), whose
status is its failure document's or else the one its items derive (any
`INPUT_REJECTED`, else any `BLOCKED`, else `VERIFIED`), whose items name the
requested module, and whose `VERIFIED` items have the requested target family.
Checks use `pietto.check-emission.v1` and expose count and violating-row SQL
separately. Other items use `pietto.sql-emission.v1` or `v2` and are offered in batch
(project authority) order with their status. A `VERIFIED` item opens its exact
`sql`; a `BLOCKED` or `INPUT_REJECTED` item, and a whole-batch `BLOCKED`
failure document, open as a plain-text report: a heading line naming the
owner or module and the dialect, then exactly the lines that
`--format text` writes to stderr for that document (pietto 0.1.10's failure
presentation). These are the `format status` line; each CLI error as
`error KIND: MESSAGE` with ` (path: PATH)` when it has one; each blocker as
`blocker CODE REASON: DETAIL` with ` (PATH:LINE:COLUMN)` when it is located,
then `  related: ...` for its located related locations and `  hint: ...`; and
each diagnostic as `PATH:LINE:COLUMN CODE SEVERITY: MESSAGE`. Every value is
escaped as Pietto escapes text (C0 controls and DEL as `\xNN`; C1, separator
and bidi controls as `\uNNNN`), so each entry stays on one line. The
real-CLI test compares the report with Pietto's own text output. A
whole-batch `INPUT_REJECTED` document is shown as a message of the same
lines. The output limit is Pietto's 64 MiB batch limit and the deadline 60
seconds, against 4 MiB and 30 seconds for one file.

Every virtual document is read-only and holds exactly one artifact's SQL or
one report. The previews never write a source file, execute SQL, format a
buffer, discover a project root or call private core APIs.

### Requests and review commands

All review commands share the saved-file checks and invalidate a pending
result after an edit, save, close, setting change or newer preview. The
enclosing declaration can suggest a name. Only a matching compiler
response can supply SQL. Project checks and requests use the same explicit
root and contract rules as module previews.

- A request is a local, saved UTF-8 file up to 1 MiB under a single project
  root. The editor buffer must equal the bytes read from disk. Pass the
  original bytes to `emit-sql --request=-` over stdin, check the returned
  model, module, byte count and SHA-256, and show the exact verified SQL
  separately from the report. A refused request has no SQL document.
- The report reads emitted columns, `order_item` UTF-8 byte ranges, measure
  branches, grain and the overlap keys of each output. It preserves unknown
  information. A malformed section invalidates the report. Index advice is
  opt-in on PostgreSQL and MySQL. Check for `--index-advice` in CLI help,
  then match the advice to the statement hash before showing candidates,
  conditions or counterexamples. The extension produces no index DDL.
- `emit-sql --kind=check` offers count and violating-row statements
  separately. An ordinary module batch can contain both queries and checks.
  `emit-change` produces a plain-text report with unverified bindings,
  statement locations and the compiler's review warnings. Validate the
  statement kind and warnings before exposing any statement.
- `migrate --since=RELEASE --list` reports affected expressions in a file
  or a project. The original `migrate FILE` quick fix keeps its separate
  diff behavior. Neither route writes migrated files.

## Pietto Models

A tree view in the Explorer, `pietto.models`, shown once a Pietto document
has activated the extension. Its top-level nodes are the resolved roots of
`pietto.projectRoots`; with none, its welcome content offers
`pietto.selectProject`. There is no single-file view.

Each root runs `explain --project=ROOT --format=json` exactly as the project
preview runs Pietto, with the selected launcher, the value joined to
its option, the `/mnt` mapping for a `wsl.exe` launcher, the 64 MiB output
limit and the 60 s deadline, and any error output fails the run. The column
view reads the project from disk, so the root node says `shows the saved
files` while one of its files is unsaved.

`src/models.ts` reads the document strictly and never shows part of one:

- Schema 2 roots and, from Pietto 0.2.5, schema 4 roots provide
  `pietto.project-relation-columns.v1`. A legacy explanation or root error
  can arrive as `pietto.project-explain.v1`. Other formats are refused.
- The exit code must be the one `ok` documents: 0 for `true`, 1 or 2 for
  `false`. With `ok` true, `relations` is listed and `cli_errors` must be
  empty; with `ok` false, `relations` must be `null`, and the root shows each
  CLI error as `project error: KIND: MESSAGE` and the number of diagnostics,
  which the language server already shows in Problems.
- Relations keep the document order and identity: `kind name` with the
  module as description, nothing merged, sorted or dropped. A column is
  `name: Type` with its nullability verbatim; `enum` and `shape` add their
  declaring module, `type_alias` and `unknown` their kind, and a `collection`
  lists its element columns, which must not be collections.
- An unknown relation kind, type kind or nullability, a missing or mistyped
  field it reads, invalid JSON, an exit code that disagrees with `ok`, error
  output, or output over the limit replaces the root's children with one line
  that names the reason. Fields it does not read are ignored.
- Labels and descriptions are plain text. Relation columns have no source
  locations. A server reporting 0.2.9 or later also enables a separate
  `describe --project` call with the same bounds. Its `pietto.catalog.v1`
  names and locations support model and member navigation. The extension
  accepts only nodes from the current listing, with a clean trusted root,
  a local project-relative file and matching text at the converted UTF-16
  range. Dependency identifiers do not become paths.

Runs happen only while the view is visible and the workspace is trusted: when
the view becomes visible, on **Pietto: Refresh Models**, on a change of any
`pietto.*` setting, of workspace folders or of trust, and 500 ms after the
last save of a `.pietto` file or `pietto.toml` inside a root. A save stops the
root's running `explain` at once and drops its result. A root has at most one
`explain` process: each new run first cancels the previous one and starts
only after its process has exited; a run that a newer trigger replaced shows
nothing. A cancelled or timed-out run of a preview or of the view counts as
ended only once its process has exited. A hidden view keeps its last result
and lists every root again when it becomes visible.

## Target diagnostics

An interim extension feature: `pietto lsp` publishes `pietto check`
diagnostics only, and Pietto's decisions D75.09 and ED.06 keep backend
refusals out of the server and leave target readiness in the editor to the
extension for now. With the resource setting
`pietto.targetDiagnostics` (default `false`), a save runs `emit-sql` and puts
what it refuses into a second collection, `pietto-target`, as Warnings with
the source `pietto emit-sql (DIALECT)`, so the quick fixes, which read only
source `pietto`, never act on them. The server and its contract are
unchanged.

- Scopes: a save of a file of the `file` scheme schedules each scope it
  belongs to: every root of `pietto.projectRoots` that holds it as a `pietto`
  document, its `pietto.toml` or its `pietto.emissionContract`, else, for a
  `pietto` document outside every root, the file itself. A root runs
  `emit-sql --project=ROOT --all --dialect=DIALECT --emission-contract=CONTRACT
  --format=json`, the preview's batch form without `--module`, with 64 MiB and
  60 s; a file runs the single-file preview's command with 4 MiB and 30 s.
  Both go through `run()` of `src/preview.ts` with the selected launcher, an argv array, no shell,
  the `/mnt` mapping of a `wsl.exe` launcher, and any stderr counts as a
  failure. Nothing runs without Workspace Trust, with the setting off, with a
  dialect outside the four project targets, for a root without a contract, or
  while any file of the scope is unsaved.
- Freshness: each scope is debounced by 500 ms after its last save and runs
  one process at a time; a new run cancels the old one. An edit of a file of
  the scope cancels its timer and run and clears its entries; closing a file
  outside every root clears its own. A change of any `pietto.*` setting or of
  the workspace folders clears every scope. A result is shown only if its run
  is still the scope's current one after the files it names are read, so a
  stale result is dropped. Each file shows the entries of every scope that
  names it, in scope order.
- Reading: the single-file response must be a CLI JSON v1 `emit-sql`
  envelope of that dialect for that input path, whose `ok` and exit code are
  the ones its `cli_errors` and error diagnostics give. The batch is read by
  the preview's `parseBatch` (exit code, status and items agree), with every
  module a normalized relative path and every `VERIFIED` item of the dialect.
  Each document that is not `VERIFIED` gives, in document order, its CLI
  errors except the project loading kinds that `pietto lsp` reports itself
  (`project_root`, `config_read`, `config_parse`, `config_schema`,
  `project_path`, `project_glob`, `project_resource`, `source_read`), then its
  `PIE-B` blockers and its `PIE-B` diagnostics. A document with an error
  diagnostic that is not `PIE-B` gives nothing (the check errors are the
  server's; `PIE-I` is not shown in this version); warnings do not count. An
  item's entries start with `KIND NAME: `. A blocker reads
  `REASON: DETAIL` with its suggestion on a second line; a diagnostic reads as
  `pietto lsp` shows one; a CLI error reads `KIND: MESSAGE` with
  ` (path: PATH)` when it has one, escaped as the preview report escapes
  text. Every entry is kept: no deduplication and no winner.
- Places: a located entry and its located related items keep their
  positions, converted as `pietto lsp` converts those of a closed disk file:
  one-based code-point columns to UTF-16, a leading BOM not counted, LF, CRLF
  and CR as line breaks, a missing end as the start, and clamped at the last
  position. An entry without a location goes to the start of its item's
  module; of a whole-batch document, a contract CLI error with a path goes to
  the contract file and everything else to `pietto.toml`; in single-file mode,
  to the file.
- Failures: a response that is not valid JSON, has an unknown `format`,
  `schema_version` or field shape, or disagrees with its exit code, a timeout
  or an interpreter that cannot be started gives one Warning with the reason
  at the start of `pietto.toml` (the file in single-file mode) and no partial
  result.

## Quick fixes

One code action provider for `pietto` documents of the `file` scheme (an
untitled buffer has no project root and no file to migrate) maps the
diagnostics in the requested range to quick fixes in `src/actions.ts`. It reads
only the public diagnostic fields: `source` `pietto`, the `PIE-` code and, for
`PIE-S2708`, the severity, which the diagnostics contract fixes as a Warning
outside a project and an Error in a `schema_version = 1` project, where the fix
is `schema_version = 2` rather than a root. It never reads a message, so an
editor-only message, which has no code, gets no action. All diagnostics of one
fix share one action.

- `PIE-S2708` (Warning): **Select project root** runs the existing
  `pietto.selectProject` command without a target, so the person picks the
  folder and the command writes `pietto.projectRoots`; the settings change
  restarts the server. A file inside a selected root that its `[sources]`
  leaves out gets the same Warning, but choosing that root again writes the
  same value and changes nothing; the README sends that case to `pietto.toml`.
- `PIE-P1000`: **Preview migration (pietto migrate)** runs the internal
  `pietto.previewMigration` command with the document URI. It needs Workspace
  Trust and a saved, unchanged file document, and runs `pietto migrate FILE`
  through the selected interpreter with `-I` and the path as a separate
  argument (mapped to `/mnt` for a `wsl.exe` launcher), with the 30 s and
  4 MiB limits of the single-file SQL preview. `PIE-P1000` is every syntax error, not only
  a retired spelling; for an ordinary one `migrate` fails with the same
  diagnostic. Offering the fix only for retired spellings would need a
  structured core marker, not the message. `migrate` has no JSON form: only
  exit 0 with empty stderr counts as a migration, and its stdout is then the
  whole source; any other exit shows stderr in an error message and never
  stdout. The result opens in `vscode.diff` against the file itself; the
  migrated side is a `pietto-migration-preview` virtual document, read-only,
  with a leading BOM left out as VS Code leaves it out of the file's side. A
  document edit or close, a settings change or a newer SQL or migration
  preview while it runs opens nothing. The command writes no file and applies
  no edit.

## Windows desktop with a WSL interpreter

When `pietto.pythonPath` is `wsl.exe` on Windows, `src/launch.ts` maps drive
paths to `/mnt/<drive>/…` for the project roots and, through the client's
`uriConverters`, for document URIs in both directions. Other paths are passed
unchanged, so projects on the WSL file system are for Remote WSL, where the
extension runs inside WSL (`extensionKind: workspace`) and needs no mapping.

## Trust

`capabilities.untrustedWorkspaces` is `limited`. In Restricted Mode the
extension starts no process, including for target diagnostics. Executable
settings are restricted. Highlighting, snippets, folding, TOML help and
local JSON schemas work. The Pietto Models view shows one line
that asks for trust and runs nothing.

## What the extension does not do

Pietto source completion and formatting come from `pietto lsp`. The
extension has no connection view, database configuration, telemetry,
source upload or automatic installation. Its **Select project root**
quick fix writes only `pietto.projectRoots` for the folder you pick.
The adapter of 0.1.0 and 0.1.1 that provided broader hover,
completion, definition, outline and the model and connection views imported
private Pietto modules, so it remains removed. The current standard-LSP
features and the Pietto Models view use only public core contracts; they do
not restore the connection view or broader binding categories.
