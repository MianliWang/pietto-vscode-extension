# Changelog

## 0.5.0 (2026-12-29)

Install Pietto 0.2.9 for the model catalog, request previews and the latest
snippets. The published 0.2.9 wheel does not include index advice, signature
help, inlay hints, semantic tokens or rename. Those features require a
compiler or language server that advertises them.

- Preview SQLite files and both SQLite and DuckDB projects. Target diagnostics
  use the same dialect rules.
- Browse models, paths, dimensions, measures and grain from the Pietto 0.2.9
  catalog. Click a model or member to navigate to its declaration.
- Show scope, version, dialect and server state in the status bar. Watch
  external source changes and preserve unsaved edits on restart. A config
  edit while the language server restarts invalidates a pending project
  preview.
- Complete and check `pietto.toml` locally. Preview and target diagnostics use
  the selected root's contract for the dialect unless explicitly overridden.
- Add `check`, `rollup`, `cube`, `grouping sets` and model `path` snippets.
  Project constants are available from Pietto 0.2.8.
- Complete and validate model requests and emission contracts with local JSON schemas.
- Preview saved model requests with a separate report of `additive` and
  `overlap_keys` for each measure read. Inspect verified SQL for columns,
  ordering and grain. Show index candidates, conditions and counterexamples
  with a compiler that offers `--index-advice`.
- Review change statements and warnings, check SQL and the effects of
  `migrate --since` without executing statements or writing migrations.
- Offer workspace `.venv` interpreters and the active Python extension's
  selection for confirmation. A trusted CLI can be selected directly in
  User or Remote settings with `pietto.executablePath`.
- Use signature help, inlay hints, rename and semantic tokens when the
  server offers them. Show missing providers in the status tooltip.
- Keep the SQL of queries and checks in the same module. Show the violation count and
  violating rows separately. Recognize schema 4 relation columns from Pietto 0.2.5.
- Highlight change blocks and recursive relations. Type `change` for a
  create and insert example or `recursive` for distinct or bounded walks.
  These snippets need Pietto 0.2.7.
- Highlight models and paths, checks, grouping sets, explicit null ordering
  and the new temporal built-ins. Use the `model` snippet to declare
  measures with Pietto 0.2.9.
- Refresh the grammar fixtures from the compiler vocabulary and parser
  oracle. Exercise the released wheels through 0.2.9 in CI.
- **Pietto: Preview Project SQL (Module)** leaves the location out of the
  report line of a diagnostic without a source path, as pietto 0.2.1 and later
  leave it out of their own `--format text` output:
  `PIE-S2102 error: Unknown field: emial` instead of
  `None:1:1 PIE-S2102 error: Unknown field: emial`.

## 0.4.0 (2026-11-13)

- With pietto 0.1.11, the editor gets the language server's hover, go to
  definition, outline, **Go to Symbol in Workspace**, links on import paths,
  **Format Document** and completion. The extension turns on each feature
  that the server announces, without a version check, so pietto 0.1.10, which
  announces diagnostics only, still works without them; 0.1.10 stays the
  minimum. Hover and definition cover a shape field's type, a `type` alias's
  base type and `from` references and, depending on single file or project
  mode, some field and `let` reads and relationship calls (see the README).
  Workspace symbols search the modules of the project roots and the open
  files, and in single file mode only the open files. Import links appear only
  in modules of a `schema_version = 2` project root. Completion lists the
  keywords, the builtins and the names that the open file writes, and in
  Pietto files it replaces VS Code's word-based suggestions; the snippets
  stay. Format on save stays off by default; the README shows the `[pietto]`
  setting that turns it on, and a file that `pietto fmt` refuses is then saved
  as typed. This does not restore the removed private Python adapter or the
  connection view.
- The **Pietto Models** view returns, rebuilt on Pietto's public, alpha
  relation columns (`pietto explain --project --format json`,
  `pietto.project-relation-columns.v1`). Under each project root it lists
  every table and query in project order with its output columns: name, type,
  nullability, the declaring module of an enum or shape, and the element
  columns of a collection. It reads the saved files only and marks a root with
  unsaved files. It runs when the view becomes visible, after a save in the
  root, on a `pietto.*` setting change and with **Pietto: Refresh Models**,
  one run per root at a time, and never while the view is hidden or the
  workspace is untrusted. Output it cannot read replaces the whole root with
  one line that says so. Nodes do not navigate.
- **Pietto: Preview SQL (Single File)** previews MySQL as well as PostgreSQL,
  by the new `pietto.sqlDialect` setting or a `{"dialect": ...}` command
  argument.
- **Pietto: Preview Project SQL (Module)** runs the public batch
  `pietto emit-sql --project ROOT --all --module MODULE` for the active module
  of a project root, with the dialect and the new `pietto.emissionContract`
  setting (or command arguments). It refuses while any file of the root is
  unsaved, offers the module's tables and queries in project order, opens the
  exact SQL of a `VERIFIED` item, and opens a `BLOCKED` or `INPUT_REJECTED`
  document as a plain-text report with the same lines as Pietto's own
  `--format text` failure output: CLI errors, blockers with their locations,
  related locations and hints, then diagnostics, with control characters
  escaped. A result whose batch status disagrees with its items or failure
  document is refused. Both previews ignore JSON fields they do not read and
  refuse an unknown document format. Both need pietto 0.1.10, like the
  language server.
- Target diagnostics, an interim extension feature behind the new
  `pietto.targetDiagnostics` setting (off by default): after a save, the
  extension runs `pietto emit-sql` for the `pietto.sqlDialect` target, over
  every public table and query of a project root with its
  `pietto.emissionContract` (a root without one is skipped), or for a file
  outside every root, and shows its backend refusals (`PIE-B…`) and its own
  errors as Warnings in their own collection, with the source
  `pietto emit-sql (DIALECT)`. A refusal without a location is shown at the
  start of its module, named by its table or query. A table, query or file
  with an error that is not `PIE-B…` gets nothing: a check error, which the
  language server reports, or an IR error (`PIE-I…`), which this version does
  not show. A warning does not hide its refusals. An edit clears the entries
  of its root until the next save, and a stale result is dropped. Nothing
  runs in Restricted Mode. The language server is unchanged.
- Quick fixes keyed on public diagnostic codes, never on message text:
  `PIE-S2708` (the single-file Warning at an import or export) offers
  **Select project root**, which writes the chosen folder to
  `pietto.projectRoots`; `PIE-P1000` offers **Preview migration (pietto
  migrate)**, a diff of the saved file and the output of `pietto migrate FILE`
  in a read-only document. Nothing is written; an unsaved file or a refusal
  such as `PIE-P1011` opens no diff.
- The language server restarts when a `pietto.toml` inside a selected project
  root is created, changed or deleted, and on a change of any `pietto.*`
  setting, half a second after the last such change. Modules changed outside
  the editor still need **Pietto: Restart Language Server**.
- A preview whose interpreter cannot be started at all, such as an empty
  `pietto.pythonPath`, shows an error message with the cause.

## 0.3.0 (not released; first shipped in 0.4.0)

- **Pietto: Preview PostgreSQL SQL (Single File)** opens one PostgreSQL SQL
  artifact for a saved, unchanged `.pietto` file. It invokes the public
  `pietto emit-sql` command through the selected interpreter and never executes
  SQL or writes the source file.

## 0.2.1 (2026-11-07)

- An extension and Marketplace icon again, now the Pietto icon of the Pietto
  brand kit, and a file icon from the kit for `.pietto` files that VS Code
  shows where the file icon theme has only a generic icon for them.
- Marketplace details: keywords, a homepage, an issue tracker and a banner
  color.
- Snippets for the pietto 0.1.10 language: `constant` (a top-level constant),
  `query` with a typed parameter, `asof` (an asof JOIN), `collect` (a query
  that collects a relation let), `unnest`, `median`, `quantile`, `variance`,
  `count_distinct` of two fields, and `any` and `all` over the rows of a group.
  The query parameter, `collect` and `unnest` work in explicit-module projects
  (`schema_version = 2`). Each snippet, expanded, passes `pietto check` and
  `pietto fmt --check`.
- `unnest(` is highlighted as a built-in call.

## 0.2.0 (2026-11-07)

- Diagnostics come from the Pietto language server, `pietto lsp`, which needs
  pietto 0.1.10 or later in the Python that `pietto.pythonPath` names. The
  server starts only in a trusted workspace; a missing or older pietto gets
  one error message instead of a restart loop.
- Explicit project roots live in the `pietto.projectRoots` setting, written by
  **Pietto: Select Explicit Project Root** and cleared by **Pietto: Use Single
  File Mode**. With `wsl.exe` as the launcher on the Windows desktop, drive
  paths map to `/mnt`.
- The grammar is rebuilt from Pietto's grammar and built-in catalogs, and the
  snippets follow Pietto's canonical style.
- Removed, until Pietto has public contracts for them: hover, completion, go
  to definition, the outline, the **Pietto Models** and **Pietto
  Connections** views, the connection preview, their commands and the
  `pietto.analysisDelay` and `pietto.analysisTimeout` settings. They ran on a
  Python adapter that imported private Pietto modules: 0.1.0 accepted only
  pietto 0.1.2, and 0.1.1 was tested with pietto 0.1.2 and 0.1.3 and tried
  any other pietto without a guarantee. See
  [Removed in 0.2.0](README.md#removed-in-020).
- No extension icon: the 0.1.1 icon was left out.

## 0.1.1 (2026-10-16)

- The Pietto brand mark as the extension and Marketplace icon.
- Support for pietto 0.1.3 next to 0.1.2. Any other pietto, newer or locally
  modified, is no longer refused: the adapter tries it and marks it as
  unverified.
- With pietto 0.1.3 in an explicit-module project, editing assistance, the
  outline and the **Pietto Models** view follow relation lets, query
  parameters, typed VALUES, relation reads, captures, computed groups and
  table-function inputs.
- More contextual highlighting and project snippets.

## 0.1.0 (2026-10-13)

- First version: highlighting, snippets and folding for `.pietto` files, and,
  through a Python adapter for pietto 0.1.2, diagnostics, hover, completion,
  go to definition, an outline, the **Pietto Models** and **Pietto
  Connections** views and a connection preview.
