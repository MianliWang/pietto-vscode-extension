"""Snapshot the Pietto language for the TextMate grammar tests.

Usage, with a matching Pietto wheel, antlr4-python3-runtime and Rust:

    python -I -B tests/sync_language.py TREE [TREE ...]

Only use trusted source archives. The script runs each tree's Rust parser
test and Python ANTLR oracle. Each TREE is an extracted Pietto source tree, such as
`git -C pietto archive REV | tar -x -C TREE`. The script computes each tree's
git tree id itself and writes, for the union of the trees:

- tests/fixtures/language.json: the keywords of grammar/Pietto.g4 (all of
  them and those a name may also spell, checked against the tree's generated
  lexer), the additional contextual words assigned by the native parser,
  and the built-in names of grammar/vocabulary.json.
- tests/fixtures/corpus.json: every ```pietto block of README.md,
  docs/language.md, docs/style.md and docs/worked-example.md and every
  examples/**/*.pietto file, once per distinct text, with each origin (tree
  id, path, line) and, from the tree's own lexer and parser, the position and
  role (keyword or name) of each keyword token, and the string, number and
  comment spans.

An origin's line is the one-based file line of the block's first line.
The spans use zero-based lines and UTF-16 columns, as TextMate does.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ("README.md", "docs/language.md", "docs/style.md", "docs/worked-example.md")
NAME_RULES = ("identifier", "softKeyword", "typeArgumentName")


def git_tree_id(path: Path) -> str:
    """The git tree id of a directory, as `git write-tree` would record it."""

    def digest(kind: bytes, data: bytes) -> bytes:
        return hashlib.sha1(b"%s %d\0" % (kind, len(data)) + data).digest()

    def tree(directory: Path) -> bytes:
        entries = []
        for child in directory.iterdir():
            name = child.name.encode()
            if child.is_symlink():
                entries.append((name, b"120000", digest(b"blob", os.readlink(child).encode())))
            elif child.is_dir():
                entries.append((name + b"/", b"40000", tree(child)))
            else:
                mode = b"100755" if child.stat().st_mode & 0o111 else b"100644"
                entries.append((name, mode, digest(b"blob", child.read_bytes())))
        entries.sort()
        return digest(b"tree", b"".join(m + b" " + n.rstrip(b"/") + b"\0" + h for n, m, h in entries))

    return tree(path).hex()


def grammar_words(text: str) -> dict[str, list[str]]:
    text = re.sub(r"//[^\n]*", "", text)
    keywords: dict[str, list[str]] = {}
    # A lexer rule may span lines and quote a `;`.
    for rule, body in re.findall(r"^([A-Z][A-Z_]*)\s*:((?:'(?:\\.|[^'\\])*'|[^';])*);", text, re.MULTILINE):
        spellings = re.findall(r"'([^']*)'", body)
        if spellings and all(s.isalpha() for s in spellings):
            keywords[rule] = spellings
    rules = dict(re.findall(r"^([a-z]\w*)\s*:(.*?)^\s*;", text, re.MULTILINE | re.DOTALL))

    def spell(names: set[str]) -> list[str]:
        return sorted({s for name in names & keywords.keys() for s in keywords[name]})

    def tokens(*names: str) -> set[str]:
        return {t for name in names for t in re.findall(r"\b[A-Z][A-Z_]*\b", rules[name])}

    return {
        "keywords": spell(set(keywords)),
        "names": spell(tokens(*NAME_RULES)),
        "_rules": sorted(keywords),
    }


def blocks(tree: Path):
    for name in DOCS:
        lines = (tree / name).read_text(encoding="utf-8").splitlines()
        index = 0
        while index < len(lines):
            fence = re.match(r"^(\s*)```(pietto\b.*)$", lines[index])
            if fence:
                indent, start = len(fence.group(1)), index + 1
                end = start
                while not re.match(r"^\s*```\s*$", lines[end]):
                    end += 1
                text = "".join(line[indent:] + "\n" for line in lines[start:end])
                yield {"path": name, "line": start + 1, "fence": fence.group(2).strip()}, text
                index = end
            index += 1
    for path in sorted((tree / "examples").rglob("*.pietto")):
        yield {"path": path.relative_to(tree).as_posix(), "line": 1}, path.read_text(encoding="utf-8")


def catalog(vocabulary: dict) -> dict[str, list[str]]:
    if vocabulary["schema"] != "pietto.vocabulary.v1":
        raise ValueError("unsupported Pietto vocabulary")
    builtins = vocabulary["builtins"]
    return {
        "types": builtins["types"],
        "functions": builtins["functions"] + builtins["specialFunctions"],
        "aggregates": builtins["aggregates"] + builtins["groupTestAggregates"],
        "windowFunctions": builtins["windowFunctions"],
    }


def native_trees(tree: Path, texts: list[str]) -> list[dict]:
    """Use the same layout, header and contextual-keyword passes as the parser oracle."""
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "sources.jsonl"
        target = Path(tmp) / "trees.jsonl"
        source.write_text(
            "".join(
                json.dumps({"source": i, "text": text, "path": "snippet.pietto"}) + "\n"
                for i, text in enumerate(texts)
            ),
            encoding="utf-8",
        )
        env = dict(os.environ, PIETTO_PARSE_ORACLE=str(source), PIETTO_PARSE_TREES=str(target))
        env.setdefault("CARGO_TARGET_DIR", str(Path(tmp) / "target"))
        subprocess.run(
            ["cargo", "test", "--locked", "-p", "pietto-syntax", "--test", "oracle_parse", "--", "--ignored"],
            cwd=tree / "rust",
            env=env,
            check=True,
            stdout=sys.stderr,
        )
        records = [json.loads(line) for line in target.read_text(encoding="utf-8").splitlines()]
    if [r["source"] for r in records] != list(range(len(texts))):
        raise ValueError(f"{tree}: native parser did not retain every corpus tree")
    return records


def parse_tree(tree: Path) -> None:
    # Each input runs in a separate interpreter so that generated modules from
    # one revision cannot supply another revision's token names or parse rules.
    from antlr4 import InputStream
    from importlib.resources import files
    from pietto.parser_api import parse_source

    sys.path.insert(0, str(tree / "scripts"))
    from dump_parse import PiettoParser, _oracle_tree
    from parser_oracle.PiettoLexer import PiettoLexer

    vocabulary = json.loads((tree / "grammar/vocabulary.json").read_text(encoding="utf-8"))
    if vocabulary != json.loads(files("pietto").joinpath("vocabulary.json").read_text(encoding="utf-8")):
        raise ValueError(f"{tree}: install a matching Pietto wheel")
    for kind, generated in (("lexer", PiettoLexer), ("parser", PiettoParser)):
        for key, names in vocabulary[kind].items():
            if names != getattr(generated, key):
                raise ValueError(f"{tree}: vocabulary and {kind}.{key} disagree")

    request = json.load(sys.stdin)
    keywords = {getattr(PiettoLexer, name) for name in request["rules"]}
    literals = {s[1:-1] for s in PiettoLexer.literalNames if s.startswith("'") and s[1:-1].isalpha()}
    if literals - set(request["spellings"]):
        raise ValueError(f"{tree}: unrecognized keyword literals")
    layout = {-1, PiettoLexer.NEWLINE, PiettoParser.INDENT, PiettoParser.DEDENT}
    contextual = {getattr(PiettoParser, word.upper()) for word in request["contextual"]}
    name_parents = {PiettoParser.ruleNames.index(name) for name in NAME_RULES}

    def facts(text: str, record: dict) -> dict:
        result = parse_source(text)
        types = [int(kind) for kind in record["tokens"].split()]
        if _oracle_tree(types) != record["tree"]:
            raise ValueError(f"{tree}: native and ANTLR trees disagree on {text[:80]!r}")
        # NEWLINE and the two synthetic indentation tokens can differ from
        # the raw lexer stream. All other tokens retain their source order.
        lines = re.split(r"\r\n|\r|\n", text)
        tokens = PiettoLexer(InputStream("\n".join(lines))).getAllTokens()
        raw = (token for token in tokens if token.type not in layout)
        indices = (i for i, kind in enumerate(types) if kind not in layout)
        located = dict(zip(indices, raw, strict=True))
        roles, strings, numbers, comments = [], [], [], []
        stack = []
        for item in record["tree"].split():
            if item == ")":
                stack.pop()
                continue
            index = int(item[1:])
            if item.startswith("r"):
                stack.append(index)
                continue
            if index not in located:
                continue
            token = located[index]
            kind = types[index]
            if kind != token.type and not (
                token.type == PiettoLexer.IDENTIFIER
                and (kind in contextual or kind == PiettoParser.CONSTANT_NAME)
            ):
                raise ValueError(f"{tree}: unmatched token {token.text!r}")
            if kind in contextual and PiettoParser.symbolicNames[kind].lower() != token.text:
                raise ValueError(f"{tree}: unexpected contextual spelling {token.text!r}")
            if kind in keywords or kind in contextual or token.text in request["contextual"]:
                role = (
                    "name"
                    if stack[-1] in name_parents
                    or kind in {PiettoLexer.IDENTIFIER, PiettoParser.CONSTANT_NAME}
                    else "keyword"
                )
                roles.append([token.line - 1, token.column, token.text, role])
            if token.type in (PiettoLexer.STRING, PiettoLexer.UNTERMINATED_STRING, PiettoLexer.NUMBER):
                spans = numbers if token.type == PiettoLexer.NUMBER else strings
                spans.append([token.line - 1, token.column, token.column + len(token.text)])
        for number, line in enumerate(lines):
            for column, char in enumerate(line):
                if char == "#" and not any(s[0] == number and s[1] <= column < s[2] for s in strings):
                    comments.append([number, column])
                    break
        for spans, columns in ((roles, (1,)), (strings, (1, 2)), (numbers, (1, 2)), (comments, (1,))):
            for span in spans:
                for i in columns:
                    span[i] = len(lines[span[0]][: span[i]].encode("utf-16-le")) // 2
        return {
            "keywords": roles,
            "strings": strings,
            "numbers": numbers,
            "comments": comments,
            "diagnostics": [d.code for d in result.diagnostics],
        }

    endings = ["\n", "\r\n", "\r"]
    checks = [e.join(["shape S:", "    id: Int", "shape T:", "    id: Int", ""]) for e in endings]
    checks.append('query q:\n    from orders\n    select s = "😀" # label\n')
    texts = checks + request["texts"]
    records = native_trees(tree, texts)
    results = [facts(text, record) for text, record in zip(texts, records, strict=True)]
    for ending, check in zip(endings, results):
        if (
            check["keywords"] != [[0, 0, "shape", "keyword"], [2, 0, "shape", "keyword"]]
            or check["diagnostics"]
        ):
            raise ValueError(f"{tree}: line-ending check failed for {ending!r}")
    if results[len(endings)]["comments"] != [[2, 20]]:
        raise ValueError("UTF-16 column self-check failed")
    json.dump(results[len(checks) :], sys.stdout)


def parse(
    tree: Path, rules: list[str], spellings: list[str], contextual: list[str], texts: list[str]
) -> list[dict]:
    request = {"rules": rules, "spellings": spellings, "contextual": contextual, "texts": texts}
    process = subprocess.run(
        [sys.executable, "-I", "-B", __file__, "--parse-tree", str(tree)],
        input=json.dumps(request),
        stdout=subprocess.PIPE,
        check=True,
        text=True,
    )
    return json.loads(process.stdout)


def main(arguments: list[str]) -> int:
    if not arguments:
        print(__doc__, file=sys.stderr)
        return 2
    trees = [(Path(argument).resolve(), git_tree_id(Path(argument).resolve())) for argument in arguments]
    language: dict[str, set[str]] = {}
    corpus: dict[str, dict] = {}
    for tree, tree_id in trees:
        words = grammar_words((tree / "grammar" / "Pietto.g4").read_text(encoding="utf-8"))
        rules = words.pop("_rules")
        vocabulary = json.loads((tree / "grammar/vocabulary.json").read_text(encoding="utf-8"))
        parser_only = set(vocabulary["parser"]["symbolicNames"]) - set(vocabulary["lexer"]["symbolicNames"])
        contextual = sorted(name.lower() for name in parser_only - {"INDENT", "DEDENT", "CONSTANT_NAME"})
        for key, values in {**words, **catalog(vocabulary)}.items():
            language.setdefault(key, set()).update(values)
        language["keywords"].update(contextual)
        language["names"].update(contextual)
        fresh: list[str] = []
        for origin, text in blocks(tree):
            entry = corpus.setdefault(text, {"origins": [], "text": text})
            entry["origins"].append({"tree": tree_id, **origin})
            if "parsedBy" not in entry:
                entry["parsedBy"] = tree_id
                fresh.append(text)
        for text, facts in zip(fresh, parse(tree, rules, words["keywords"], contextual, fresh), strict=True):
            corpus[text].update(facts)
    fixtures = ROOT / "tests" / "fixtures"
    fixtures.mkdir(parents=True, exist_ok=True)
    snapshot = {"trees": [tree_id for _, tree_id in trees], **{k: sorted(v) for k, v in language.items()}}
    (fixtures / "language.json").write_text(json.dumps(snapshot, indent=2) + "\n", encoding="utf-8")
    # One block per line, so that a diff shows the blocks that changed.
    blocks_json = ",\n".join(json.dumps(block, ensure_ascii=False) for block in corpus.values())
    document = f'{{"trees": {json.dumps(snapshot["trees"])}, "blocks": [\n{blocks_json}\n]}}\n'
    (fixtures / "corpus.json").write_text(document, encoding="utf-8")
    print(f"{len(corpus)} distinct blocks from {len(trees)} trees: {', '.join(snapshot['trees'])}")
    return 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--parse-tree"]:
        parse_tree(Path(sys.argv[2]))
    else:
        sys.exit(main(sys.argv[1:]))
