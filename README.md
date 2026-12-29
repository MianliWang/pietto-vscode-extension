![Pietto: a query language for analytical thinking](images/pietto-readme-banner.png)

# Pietto for VS Code

Write `.pietto` files, navigate a project and review its compiled SQL.
Highlighting, snippets, folding and the bundled JSON schemas work offline.
The extension uses the selected installation of `pietto` for diagnostics
and compiler results. It never installs Pietto, runs SQL or connects to a database.

## Install Pietto

The extension needs `pietto lsp`, which first ships in **pietto 0.1.10**.
That is the minimum, and it gives diagnostics. The
[editor features](#editor-features-pietto-0111) (hover, go to definition,
symbols, import links, formatting and completion) need **pietto 0.1.11**.
Use **pietto 0.2.7** or later for the `change` and `recursive` snippets.
Older compilers report errors for these forms. Use **Pietto: Preview Change
SQL** to review a change without applying it.

Pietto 0.2.8 adds `check` blocks and project constants. Use **pietto 0.2.9**
or later for `rollup`, `cube`, `grouping sets` and the `model` and `path`
snippets. In an explicit-module
project, start with a relation that has a unique key. Type `model`, select its
name and choose the column to sum. Try the [orders and lines example](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/models.md).
Highlighting also recognizes checks, grouping sets and explicit null ordering.
Changing the interpreter changes which forms the compiler accepts.

Install the current release in a virtual environment with standard CPython
3.13 or 3.14.

```bash
python3.13 -m venv ~/.venvs/pietto
~/.venvs/pietto/bin/python -m pip install "pietto>=0.1.10"
~/.venvs/pietto/bin/pietto lsp --help    # prints "usage: pietto lsp"
```

On Windows:

```powershell
py -3.13 -m venv $HOME\.venvs\pietto
~\.venvs\pietto\Scripts\python.exe -m pip install "pietto>=0.1.10"
~\.venvs\pietto\Scripts\pietto.exe lsp --help    # prints "usage: pietto lsp"
```

## Install the extension

In VS Code, open **Extensions** and search for
[Pietto](https://marketplace.visualstudio.com/items?itemName=MianliWang.pietto-vscode-extension)
by **MianliWang**. You can also run the following command.

```bash
code --install-extension MianliWang.pietto-vscode-extension
```

With extension 0.5.0 and the published Pietto 0.2.9 wheel you can browse
models, preview requests and review SQL for all four project targets.
Index advice and the [optional editor features](#optional-editor-features)
require a newer compiler or language server. Hover over the Pietto status
item to check which providers are available.

For an offline install, use **Extensions: Install from VSIX…** with
`pietto-vscode-extension-0.5.0.vsix`. See [Develop and verify](#develop-and-verify)
to build it locally.

## Select the interpreter

The Pietto status bar item shows the server version when available, the
selected root or single-file scope, the SQL dialect and the server state.
Click it to change the interpreter, select a root, choose a dialect or
restart the server. Hover to see the full root and which editor features
the server does not provide. A selected root can still exclude the current
file through its `[sources]` rules.

Run **Pietto: Select Python Interpreter**. You can enter an absolute path
such as `/home/ada/.venvs/pietto/bin/python`. With no launcher arguments,
the picker also suggests existing workspace `.venv` interpreters and the
selection of an already active Python extension when available. Check the
full path before confirming **Use Interpreter**. The choice is stored as
`pietto.pythonPath` in the workspace. In a window without a folder it lasts
for the session.

The extension then runs, without a shell:

```text
<pietto.pythonPath> <pietto.pythonArguments...> -I -c "import sys; from pietto.cli import main; sys.exit(main(['lsp']))"
```

That is the `pietto` console command, run in isolated mode (`-I`), so the
working directory, user site-packages and `PYTHON*` variables cannot change
which Pietto runs. Changing `pietto.pythonPath`, `pietto.pythonArguments` or
any other `pietto.*` setting restarts the server, half a second after the last
change.

Before it starts the server, the extension runs `pietto lsp --help` the same
way. If that fails (no pietto, a pietto older than 0.1.10, a wrong path), you
get one error message with the cause, for example
`ModuleNotFoundError: No module named 'pietto'`, and no server is started or
retried until you change a setting or run **Pietto: Restart Language Server**.
A server that has not answered 30 seconds after it starts gets a message too,
and the next restart replaces it. A server that stops after a good start is
restarted at most four times in three minutes. The server's own output is in
**Output › Pietto**.

### Use a CLI directly

If you already have a trusted Pietto executable with `lsp`, set
`pietto.executablePath` to its absolute path in User or Remote settings.
Every command then runs that executable with Pietto arguments, including
`lsp --help` and `lsp`. Workspace values for this setting are ignored.
The executable is responsible for its own environment. Python's `-I`,
`pietto.pythonPath`, `pietto.pythonArguments` and Windows-to-WSL path mapping
do not apply. Clear the setting to use Python again.

## Select the project root

Pietto never guesses a project root. Run **Pietto: Select Explicit Project
Root** and choose the folder that holds `pietto.toml`: a workspace folder or a
folder inside one. It is stored in that workspace folder's settings:

```json
{ "pietto.projectRoots": ["project"] }
```

Relative paths resolve against the workspace folder, and absolute paths are
accepted. Each root is the same as `pietto check --project ROOT`. You may list
several roots by editing the setting. **Pietto: Use Single File Mode** sets the
list to `[]`, so that every open file is checked on its own, as
`pietto check FILE` does. Changing the roots restarts the server.

The server checks a root when a Pietto file inside it is opened, edited or
closed. The extension watches selected roots for changes to `pietto.toml`,
`pietto-package.toml` and `.pietto` files, including changes made by
`git checkout`. Open buffers synchronize through the language client.
Changes to unopened modules and configuration files restart the client
after half a second of quiet. The client resends unsaved buffers. If your
file watcher excludes a directory, run **Pietto: Restart Language Server**.

With `pietto.toml` at the workspace root or after opening a Pietto file,
use completion in `pietto.toml` for common
tables and keys. Configuration warnings follow edits to the buffer.
Pietto remains responsible for checking the saved project and its packages.

Open [examples/project](examples/project), select it as the root, and open
`models/emails.pietto`: it imports from `models/facade.pietto`, which re-exports
`models/users.pietto`, and the Problems panel stays empty. Import paths are
relative to the project root, such as `"models/users.pietto"`.

## Diagnostics

The Problems panel shows what `pietto check` reports, as the server contract
([Pietto editor guide](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/editor-lsp.md))
describes:

- Every module that a project root selects is checked, open or not, and gets
  the diagnostics of `pietto check --project ROOT --format json`. An open file
  is checked from its unsaved buffer; nothing is written to disk.
- Every other open file, and an untitled Pietto buffer, is checked like
  `pietto check FILE`. A file that imports from another module reports the
  import as `PIE-S2708` until its project root is in `pietto.projectRoots`.
- Each `pietto check` diagnostic has its code (`PIE-…`), message (a
  suggestion follows on a second line), range and severity (Error, Warning or
  Information).
- A module left out because a module it imports has errors gets an
  Information entry at its import:
  `Not checked: this module imports <file>, which has errors.`
- Project errors read `project error: <kind>: <message>`, at the file they
  name, else at `pietto.toml`, else in a message window.
- The language server reports no backend refusals (`PIE-B…`): it runs no SQL
  dialect. The opt-in [target diagnostics](#target-diagnostics) show them
  after a save.

The server adds these editor-only messages, without a `PIE-` code, at the start
of the file:

| When | Message |
|---|---|
| Two project roots select the same file | `This file belongs to two project roots: <root 1> and <root 2>. Keep one of them in projectRoots.` |
| A selected file is open under two URIs | `This file is open under two URIs: <uri 1> and <uri 2>. Keep one of them open.` |
| Two selected files differ only in letter case | `This file is selected under two names that differ only in letter case: <name 1> and <name 2>. Rename one of them.` |
| The editor sent a partial change | `Pietto needs whole-document changes; reopen this file.` |

Run one Pietto diagnostics source per file; if another tool already runs
`pietto check` on save, turn it off.

## Editor features (pietto 0.1.11)

The following basic providers need **pietto 0.1.11** or later. The extension turns on
whatever the server announces when it starts, without looking at its version.
pietto 0.1.10 announces diagnostics only, so with it these features are absent
and nothing reports an error. Later servers extend the same providers.
Consult the [0.2.9 editor guide](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/editor-lsp.md)
for the current alpha features and their limits.

- **Hover and go to definition** follow names within the checked scope,
  including imports in explicit-module projects. Pietto 0.2.9 shows
  columns on a shape, the key and cardinality of a model path, and how
  the query counts a measure. A built-in can have a hover without a
  source location.
- **Outline** (document symbols) lists the named top-level declarations of
  the file in source order.
- **Go to Symbol in Workspace** searches those declarations in every module
  of the roots in `pietto.projectRoots`, open or not, and in the other open
  Pietto files. In single file mode (no roots) it searches only the open
  files.
- **Import links**: in a module of a `schema_version = 2` project root, the
  path of each import is a link to the module it names. A file checked on its
  own has none.
- **Format Document** formats the editor's text as `pietto fmt` formats a
  file. It writes nothing until you save and ignores the tab and indentation
  options, because `pietto fmt` has one layout. A file that `pietto fmt`
  refuses, such as one with a syntax error, gets no change.
- **Completion** includes Pietto keywords, built-ins and names from the
  open file. Pietto 0.2.9 also uses scope and offers columns after a dot.
  Snippets stay available. Type `model` to see both the keyword and the
  snippet with 0.2.9.

During an edit the server can retain the last good facts for hover
and navigation. Save the project and check it again before relying on
a result. Formatting uses the editor's text.

### Optional editor features

The **published 0.2.9 wheel** lacks the four providers below. A server
build that advertises them enables them automatically. Hover over the
status bar item to see which ones are missing.

- Type `round(`, `quantile(` or a call to a `def` or `relationship` for
  **Signature Help**. Nested commas stay in their own argument list.
- Enable **Editor › Inlay Hints** to see inferred types beside `let`
  names, selected outputs and model members. A `non-additive` marker
  depends on the grouping of that particular read.
- With semantic highlighting enabled, themes can distinguish model
  measures, dimensions, paths, constants and unresolved names.
- Use **Rename Symbol** on a local `let`, field, named output or table.
  The server checks the proposed edits together and may decline a rename,
  for example with incomplete bindings, collisions or package dependencies.
  Review implicit output names and external consumers such as contracts and
  request JSON. The server changes no database object. If the client cannot
  confirm edits to closed files, open all affected modules first.

### Format on save

The extension does not format on save by default, so no file is rewritten
without your choice. To format each Pietto file when you save it, add this to
your user or workspace `settings.json`:

```json
{
  "[pietto]": {
    "editor.formatOnSave": true
  }
}
```

A file that `pietto fmt` refuses is then saved as you typed it. The layout of
`pietto fmt` may still change in a later pietto release, which can reformat
files that were formatted before.

## Preview SQL

The preview commands open SQL that Pietto emits in a read-only editor. They
run the public `pietto emit-sql` command through the selected installation and
read only files saved on disk, so they refuse an unsaved buffer. They never
save or write a source file, execute SQL or connect to a database. A result
that goes stale while Pietto runs (the file changes or closes, for a project
preview any file of its root changes or is saved, a `pietto.*` setting
changes, or another preview starts) opens nothing.

- **Pietto: Preview SQL (Single File)** runs
  `pietto emit-sql FILE --dialect DIALECT --format json` for the active saved
  `.pietto` file, where `DIALECT` is the `pietto.sqlDialect` setting:
  `postgres` (the default), `mysql` or `sqlite`. For `duckdb`, use project
  preview with the DuckDB contract. If the file emits several artifacts, it
  asks which one to open, in compiler order. A refusal shows Pietto's
  diagnostics and opens no SQL document. It selects no project root.
- **Pietto: Preview PostgreSQL SQL (Single File)** is the same command with
  the dialect fixed to `postgres`.
- **Pietto: Preview Project SQL (Module)** previews the public tables and
  queries of the active module of a project root in `pietto.projectRoots`. It
  runs the batch form of project emission for that one module:

  ```text
  pietto emit-sql --project=ROOT --all --module=MODULE --dialect=DIALECT --emission-contract=CONTRACT --format=json
  ```

  `MODULE` is the file's path relative to the root, with `/` separators.
  For `CONTRACT` the extension reads the selected dialect's
  [emission contract](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/project-package.md#project-sql-emission)
  from the saved `pietto.toml` of that root. For example, add this to a
  schema 2 or 4 project to switch between two contracts with the status bar.

  ```toml
  [contract.postgres]
  emission_contract = "contracts/postgres.json"

  [contract.sqlite]
  emission_contract = "contracts/sqlite.json"
  ```

  A nonempty `pietto.emissionContract` overrides that selection for every
  dialect in its scope. The command argument takes precedence over both.
  Use a project-relative file path with `/` separators. Missing contracts
  never fall back to another dialect or to a snapshot.

  Every file of the root must be saved. The command lists the
  batch items in project order with their status, or opens a single item
  directly. A `VERIFIED` item opens its exact SQL. A `BLOCKED` or
  `INPUT_REJECTED` item opens a plain-text report with the same lines as
  `pietto emit-sql ... --format text` writes for it: its errors, its blockers
  (code, reason, detail, location, related locations and the `hint:`
  suggestion) and its diagnostics, with control characters escaped. So does a
  whole-project `BLOCKED` document, such as a project with errors. A refusal
  of the whole batch, such as a missing contract or a module without a public
  table or query, is shown as a message.

A keybinding can pass the dialect and the contract, which take precedence over
the settings; `pietto.previewSql` takes `{"dialect": ...}` the same way. Both
settings are per resource, so each workspace folder can have its own:

```json
{
  "key": "ctrl+alt+m",
  "command": "pietto.previewProjectSql",
  "args": {"dialect": "mysql", "emissionContract": "contracts/mysql.json"}
}
```

### Review a model request, check, change or migration

Open the saved file and run the command from the Command Palette. For a
project, select its root and save the other files under it first. Model
requests and index advice always need a project. Project requests, checks
and advice use the same contract selection as **Preview Project SQL**.

| Pietto command | What to open | What to look for |
| --- | --- | --- |
| **Preview Model Request SQL** | A `pietto.request.v1` JSON file in the project | Exact SQL and a separate report. For each output, check `additive` and `overlap_keys` before summing rows. |
| **Inspect SQL Preview** | A verified project SQL preview with compiler metadata | The available output types, nullability, ordering expressions, measure branches, grain and totals. The SQL stays unchanged. |
| **Preview Check SQL** | A query, table or named check | Select a premise or rule. The violation count and the rows that violate it are separate choices when both exist. |
| **Preview Change SQL** | A `change` declaration | A read-only text report with statement SQL, unverified objects and warnings about data removal or a predicate that could match every row. |
| **Review Changes Since Release** | A Pietto file | Enter the release you wrote the code for, such as `0.2.8`. `migrate --since … --list` reviews the selected project or the single file without rewriting it. |
| **Preview Index Advice** | A project query or table for PostgreSQL or MySQL | The compiler's ordered index keys, assumptions, counterexamples and plan reason. Requires a CLI with `emit-sql --index-advice`, which the published 0.2.9 wheel lacks. |

To try a complete example with Pietto 0.2.9, open
[examples/models](https://github.com/MianliWang/pietto/tree/v0.2.9/examples/models)
from a local checkout. Select that folder as the explicit root, choose
PostgreSQL and set `pietto.emissionContract` to `contract.json` for that
folder. Open `models.pietto` to browse the tree, then `request.json` and
run **Pietto: Preview Model Request SQL**. Try **Preview Project SQL
(Module)** on `main.pietto` and inspect `by_ship_mode`. Clear the setting
before switching to a project's per-dialect TOML configuration.

Consider order revenue grouped by shipping mode. If an order used two modes,
`additive: false` with
`overlap_keys: ["mode"]` warns that summing across modes can count that
order twice. Read the total at its own grain. **Inspect SQL Preview**
reopens the report for the selected SQL document.

The request command passes the saved UTF-8 bytes to `--request=-` on
standard input. Keep it under the selected root, at most 1 MiB, without a
BOM or symbolic links. For keybindings, use `pietto.previewRequestSql`,
`pietto.previewCheckSql`, `pietto.previewChangeSql`,
`pietto.previewIndexAdvice` or `pietto.inspectSqlPreview`. For checks,
changes and advice you can pass a `name` argument. To list migration
effects, use `pietto.previewMigrationSince` or pass `{"since":"0.2.8"}` to
`pietto.previewMigration`. Without `since` the original file diff stays available.

## Request and contract JSON

Open `request.json`, `request_*.json` or `*.request.json` and set `"format"`
to `"pietto.request.v1"`. VS Code suggests dimensions, measures, filters,
ordering and the row limit. The [request guide](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/spec/request-v1.md)
explains the expression rules. For `contract.json`, `*.contract.json` or
`contracts/*.json` use `"pietto.emission-contract.v1"`. The local schemas
check structure for recognizable Pietto documents. Use Pietto to check
bindings, expressions, target releases and premises.

## Pietto Models

With Pietto 0.2.9, expand a model to see its paths, dimensions and measures
from [`describe --project`](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/spec/semantic-catalog-v1.md).
Expand a path for its reverse cardinality or a measure for its expression,
grain and member references. The tree shows fields and unique keys separately.
Click a model or member to select the name in its saved module. Save edits
and refresh the tree before navigating. Logical dependency names and the
relation column view have no navigation action.

The **Pietto Models** view in the Explorer shows, under each root of
`pietto.projectRoots`, the tables and queries with their output columns.
Schema 2 projects work with the minimum version. Schema 4 package roots
need Pietto 0.2.5 or later. The view is read-only and reads only the saved
files: it runs the public

```text
pietto explain --project=ROOT --format=json
```

through the selected installation and shows its
[relation columns](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/spec/project-relation-columns-v1.md)
document, `pietto.project-relation-columns.v1`, which pietto 0.1.10 has.

- Tables and queries appear in project order as `table NAME` or
  `query NAME`, with their module path. Each column is `NAME: TYPE` with its
  nullability as Pietto computes it: `non_null`, `nullable` or `unknown`. An
  enum or shape column also names the module that declares it, and a
  collection column expands to its element columns.
- A project whose check fails shows how many diagnostics it has (they are in
  Problems) and no table or query. A project error is one line,
  `project error: KIND: MESSAGE`. An older compiler may return a project
  explanation without relation columns.
- A root with unsaved files is marked `shows the saved files`.
- The view runs Pietto when it becomes visible, half a second after the last
  save of a `.pietto` file or `pietto.toml` of a root, when a `pietto.*`
  setting changes, and with **Pietto: Refresh Models** (the refresh button of
  the view). It never runs while you type or while the view is hidden. A root
  runs one listing at a time. A refresh stops the running listing and hides
  its old entries until the new listing arrives. Clicks from a previous
  listing cannot open a declaration.

The column view is alpha: until Pietto freezes its public formats, a Pietto
release may change it. Output that the extension cannot read, such as an
unknown format, type kind or nullability, an exit code that disagrees with
`ok`, or any error output, replaces the whole root with one line that says so;
the view never shows part of such a result.

## Target diagnostics

`pietto check`, and so the language server, tells whether a file is valid
Pietto. Whether the selected database can get SQL for it is known only to
`pietto emit-sql`. Set `pietto.targetDiagnostics` to `true` (it is `false` by
default) to have the extension run `emit-sql` after each save and show what it
refuses as Warnings, with the selected target in the source, for example
`pietto emit-sql (sqlite)`. This is an interim feature of the extension. The
language server itself stays without backend refusals.

- Saving a `.pietto` file, `pietto.toml` or the emission contract of a project
  root runs the batch over every public table and query of the root, with the
  selected dialect and the same contract resolution as project preview.

  ```text
  pietto emit-sql --project=ROOT --all --dialect=DIALECT --emission-contract=CONTRACT --format=json
  ```

  A root with no contract configured for that target is skipped.
- Saving a Pietto file outside every root runs
  `pietto emit-sql FILE --dialect DIALECT --format json`.
- `emit-sql` reads the saved files, so it runs half a second after the last
  save and only while no file of the root is unsaved. An edit of a file of
  the root clears its entries until the next save, and a result that a later
  save or an edit makes stale is dropped. Changing a `pietto.*` setting clears
  every entry; turning the setting on shows nothing until the next save.
- Each `PIE-B…` refusal is shown at its location, or at the start of its
  module when it has none, such as `PIE-B1004 MISSING_EVIDENCE` for a premise
  that the contract lacks. A project entry starts with its table or query, for
  example `query large_items: MISSING_EVIDENCE: identifier_case_premise_missing`.
  Pietto through 0.2.7 uses `identifier_case_declaration_missing` for the
  same premise. The suggestion follows on a second line.
- `emit-sql`'s own errors are shown too, such as a contract that cannot be
  read or whose target family is not the dialect: an error of the whole batch
  at the contract file, else at `pietto.toml`; an error of one table or query
  at the start of its module.
- A table, query or file with an error that is not `PIE-B…` (such as a check
  error, which the language server shows) gets no entry; a warning does not hide its
  refusals. Project loading and configuration errors are left to the language
  server as well.
- Output this extension cannot read, or a run that fails or times out, gives
  one Warning with the reason at the start of `pietto.toml` (or of the file
  outside a root) and no partial result.

## Quick fixes

The extension contributes two quick fixes. Pietto's language server can
offer additional actions, such as number repairs and drafting a source
contract. Review the proposed edits in the editor. The extension's own two
actions are chosen by a diagnostic's public
`PIE-` code (for `PIE-S2708` also its severity), never by its message, so the
editor-only messages above, which have no code, get none.

- `PIE-S2708`, the Warning at an import or export of a file checked on its
  own, offers **Select project root**. It runs **Pietto: Select Explicit
  Project Root**, which writes the folder you choose to `pietto.projectRoots`;
  nothing is guessed. A file inside a selected root that the root's
  `[sources]` leaves out gets the same Warning: change `pietto.toml` instead,
  because choosing that root again changes nothing. A `schema_version = 1`
  project reports `PIE-S2708` as an Error that asks for `schema_version = 2`
  instead, and that gets no quick fix.
- `PIE-P1000`, a syntax error such as a retired spelling, offers **Preview
  migration (pietto migrate)**. It runs `pietto migrate FILE` on the saved
  file through the selected installation and opens a diff of the file and the
  migrated source, a read-only document. Nothing is written: to keep the
  result, run `pietto migrate FILE > FILE.new` yourself. A file with unsaved
  changes is not migrated; save it first. When `migrate` refuses, for example
  with `PIE-P1011` (manual migration), an error message shows its diagnostics
  and no diff opens. Every syntax error is `PIE-P1000`, so the fix is offered
  for an ordinary typing error too; there `migrate` reports the same
  `PIE-P1000` and no diff opens.

## Restricted Mode

An untrusted workspace keeps highlighting, snippets, folding, local JSON
schemas and TOML help. The extension launches no program. The status bar
shows **Restricted** and the **Pietto Models** view asks you to trust the
workspace. After granting trust, open a Pietto document to start the
server if one is not already open.

## Windows and WSL

With **Remote WSL** the extension runs inside WSL. Select the Linux Python, for
example `/home/ada/.venvs/pietto/bin/python`, and leave
`pietto.pythonArguments` empty.

A native Windows Python works the same way: select its `python.exe`.

The Windows desktop can also run a Pietto installed in WSL:

```json
{
  "pietto.pythonPath": "C:\\Windows\\System32\\wsl.exe",
  "pietto.pythonArguments": ["-d", "Ubuntu", "--", "/home/YOUR_LINUX_USER/.venvs/pietto/bin/python"]
}
```

Create that environment inside WSL as in [Install Pietto](#install-pietto), and
replace `YOUR_LINUX_USER` and `Ubuntu` with your own. With `wsl.exe` the
extension maps drive paths both ways, `C:\work\x.pietto` to
`/mnt/c/work/x.pietto`, for document URIs and project roots. Paths that are not
on a drive letter, such as `\\wsl.localhost\...`, are not mapped: open those
projects with Remote WSL. In this mode a project root must be on a drive
letter, written relative to the workspace folder or as `C:\work\project`, and
WSL must mount the drives at its default `/mnt`. Browser-only VS Code is not
supported.

## Changes

See [CHANGELOG.md](CHANGELOG.md) for what each version changed.

## Removed in 0.2.0

Versions 0.1.0 and 0.1.1 had hover, completion, go to definition, an outline,
the **Pietto Models** and **Pietto Connections** views, a connection preview
(`pietto-connections.json` and its JSON Schema), the commands **Refresh Models
and Connections**, **Configure Connection Preview**, **Reveal Current
Declaration** and **Copy Qualified Field Path**, and the settings
`pietto.analysisDelay` and `pietto.analysisTimeout`. They ran on a Python
adapter that imported private Pietto modules. Version 0.1.0 accepted only
pietto 0.1.2, by a fingerprint of its source; 0.1.1 was tested with pietto
0.1.2 and 0.1.3 and tried any other pietto without a guarantee, so a change to
those private modules could break them. Diagnostics now come from
`pietto lsp`, a public Pietto contract. The removed features come back when
Pietto has public contracts for them. Hover, definition, the outline and
completion now come from `pietto lsp` 0.1.11 (see
[Editor features](#editor-features-pietto-0111)); they do not restore the
removed adapter or its broader navigation. The
[Pietto Models](#pietto-models) view is rebuilt on Pietto's public relation
columns, without navigation; the **Pietto Connections** view, the connection
preview and **Copy Qualified Field Path** stay removed. Project roots now live
in the `pietto.projectRoots` setting; the roots that 0.1.0 and 0.1.1 kept in
workspace state are not carried over, so run **Pietto: Select Explicit Project
Root** again.

## Develop and verify

```bash
npm ci --ignore-scripts
npm run lint
export PIETTO_TEST_PYTHON=$HOME/.venvs/pietto/bin/python   # use 0.2.9 for the model and request checks
export PIETTO_TEST_OLD_PYTHON=$HOME/.venvs/pietto-old/bin/python   # optional: a pietto without lsp
npm test
npm run test:host
npm run test:restricted
npm run package
npm run test:vsix
```

`npm run verify` runs the lint, `npm test` and both host suites in one go.
`npm test` covers the grammar, language configuration, snippets, launch
settings, schemas, contracts, model catalog, preview reports and target
diagnostics. The grammar tests compare the grammar's word lists with
`tests/fixtures/language.json` (grammar keywords, contextual words
and the built-in names from Pietto's `grammar/vocabulary.json`) and tokenize `tests/fixtures/corpus.json` (every `pietto`
code block of Pietto's README and language, style and worked-example docs,
and every Pietto example, with the keyword roles, strings, numbers and
comments that Pietto's own parser found). Each snippet expands into a small file or
project. With a matching wheel we check it for diagnostics and run
`pietto fmt --check`. On older releases we also check that syntax added
in 0.2.7, 0.2.8 or 0.2.9 is refused. The tests use an isolated interpreter (`-I`).
Set `PIETTO_TEST_PYTHON` or install Pietto in `.local/pietto-venv`.

Regenerate fixtures only from a trusted Pietto archive. The script runs
the Rust parser test and the Python ANTLR oracle from the tree. Use a
matching installed wheel and install `antlr4-python3-runtime` in that
developer environment. Rust and Cargo are required for this step only.

```bash
tree=$(mktemp -d)
git -C ../pietto archive v0.2.9 | tar -x -C "$tree"
"$PIETTO_TEST_PYTHON" -I -B tests/sync_language.py "$tree"
npm test
```

The fixtures record the git tree id of each tree they were read from.

The host tests download VS Code stable once into `.vscode-test/` (or use
`VSCODE_EXECUTABLE`), with their own user data and extensions folders, and run
the extension against the real `pietto lsp`; on Linux they need a display
(`DISPLAY`, WSLg or `xvfb-run`). Their process checks read `/proc`, so on
other systems they print a `SKIP` line instead. Each run writes its steps and
its `SKIP` lines to `artifacts/host-results.json`
(`artifacts/restricted-host-results.json` for `test:restricted`,
`artifacts/vsix-host-results.json` for `test:vsix`). `npm run package` writes
`artifacts/pietto-vscode-extension-0.5.0.vsix`, and `npm run test:vsix` installs it into an
isolated profile and runs the host tests against it. The host steps of the
pietto 0.1.11 editor features run only when the server announces them: with
pietto 0.1.10 they print a `SKIP` line instead. Press F5 for an isolated
development host. See [verification](docs/verification.md) and
[architecture](docs/architecture.md).

For the direct launch test, set `PIETTO_TEST_CLI` to a trusted CLI path or
leave it unset to use the executable beside the test Python when present.
Set `PIETTO_REQUIRE_TYPED=1` with a development CLI to require the four
optional providers. The published server exercises the capability notice.

CI (`.github/workflows/ci.yml`) runs on every push and pull request to
`main`. On Ubuntu 26.04 with Node 22 it runs `npm ci --ignore-scripts`, the
build, the lint and the Node tests of `npm test`, with `PIETTO_TEST_PYTHON`
set to a Python 3.13 virtual environment with pietto from PyPI, once with each
of pietto 0.1.10, the minimum, 0.1.11, 0.1.12 and 0.2.0 through 0.2.9. On
Linux the host suites need a display, so CI runs them on Windows only: on
`windows-latest` with Node 22 it installs the pietto 0.2.9 wheel from PyPI
with a native Python 3.13 into `.local/pietto-venv` and runs the build, the
Node tests, `test:host` and `test:restricted`. The Windows job fails if
`test:host` skips a required provider check. `test:vsix` runs locally only.

## Limits

- One server per window. `pietto.pythonPath` and `pietto.pythonArguments` are
  read at the workspace level.
- TextMate highlighting reads one line at a time. Most Pietto keywords may also be
  names, so a clause word such as `order` or `limit` is a keyword only where
  its clause follows on the same line, and a name spelled like an operator
  (`if`, `in`, `desc`) is shown as the operator. Diagnostics are not affected.
- On Pietto 0.2.9, Find All References lists the readers of a source field
  using column lineage. It can include downstream reads through a different
  name. See [editor features in Pietto](https://github.com/MianliWang/pietto/blob/v0.2.9/docs/editor-lsp.md).
- The extension has no database connection, execution or installation
  command. Language-server features depend on the selected program.
  **Select project root** changes only `pietto.projectRoots` in the
  folder you pick.
