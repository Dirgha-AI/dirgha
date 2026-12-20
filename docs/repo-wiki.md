# Repo wiki, knowledge cards, scoped rules, and project memory

Dirgha keeps project-local context under `<repo>/.dirgha/`. Everything here is
static and deterministic: no model calls, no network access, no new runtime
dependencies. Unknown values are written as the literal string `unknown`, never
guessed.

## Repo wiki (`dirgha wiki build [--json] [--force]`)

Scans the current repository and writes:

- `.dirgha/wiki/wiki.json` — machine-readable model
- `.dirgha/wiki/index.md` — deterministic Markdown index

What is collected:

- **Module map** — directories → source files → exported symbols, plus raw
  import specifiers per file.
- **Architecture** — entry points (manifest `main`/`module`/`bin` and
  conventional files such as `src/main.ts` / `main.py`), local and external
  dependency edges resolved from static imports, and a short summary.
- **Tech stack** — languages, manifests, frameworks (from known manifest
  dependencies), and package manager (from lockfiles). Missing values are
  `unknown`.

<!-- evidence: src/project/__tests__/wiki.test.ts -->
Supported source extraction today is TypeScript/JavaScript and Python. Rust and
Go files are detected for language reporting but are not symbol-parsed. The
parser is line-oriented regex over comment-stripped source, not a full AST:
unrecognised constructs are omitted rather than invented.

Incremental rebuilds hash each source file (SHA-256). Files whose hash matches
the previous `.dirgha/wiki/wiki.json` reuse their stored symbols/imports; only
changed files are parsed (`stats.parsed` / `stats.reused` / `stats.changedPaths`).
A missing or corrupt previous index triggers a full rebuild and is reported via
`stats.previousIndex` (`missing` | `corrupt` | `used`). `--force` re-parses all
files. The output contains no timestamps or host paths, so identical inputs
produce byte-identical files.

`--json` emits the stable envelope:
`{"ok":true,"data":{"directory":".dirgha/wiki","written":{...},"stats":{...},"model":{...}}}`.

## Knowledge cards (`dirgha knowledge ...`)

Cards live in `.dirgha/knowledge/*.md`:

```markdown
---
id: auth-flow
scope:
  - src/auth/**
  - docs/auth.md
tags: [auth, security]
updated: 2026-12-20
source: docs/adr/001-auth.md
---

Auth uses signed short-lived tokens.
```

Required frontmatter: `id` (slug), `scope` (one or more repo-relative globs),
`tags` (inline or block list; `[]` allowed), `updated` (ISO date), `source`
(non-empty). Body must be non-empty. Duplicate ids are validation errors.

Commands:

```bash
dirgha knowledge validate [--json]
dirgha knowledge list [--json]
dirgha knowledge search "signed tokens" [--json]
dirgha knowledge show auth-flow [--json]
dirgha knowledge attach src/auth/login.ts [--json]
```

`attach` returns a `<knowledge_cards>` block containing cards whose `scope`
matches the path. Library helpers `cardsForPath` and `renderKnowledgeContext`
expose the same attachment for callers.

## Scoped rules (`dirgha rules ...`)

Rules live in `.dirgha/rules/*.md`:

```markdown
---
id: no-any
description: Avoid `any` in TypeScript sources
globs: [src/**/*.ts, test/**/*.ts]
activation: always
---

Do not introduce `any`.
```

Required frontmatter: `id`, `description`, `globs` (or `paths`), `activation`
(`always` | `manual` | `model-decided`), and a non-empty body.

Commands:

```bash
dirgha rules validate [--json]
dirgha rules list [--json]
dirgha rules show no-any [--json]
dirgha rules resolve src/index.ts [--json]
dirgha rules resolve src/deploy/x.ts --include-manual
dirgha rules resolve src/a.test.ts --include-model-decided
```

`resolveRules(rules, path, options)` returns rules matching the path:
`always` rules activate automatically, while `manual` and `model-decided`
rules require their explicit flag or id (`--include-manual`, `--manual <id>`,
`--include-model-decided`, `--model-decided <id>`).

Glob syntax: `*` within a segment, `**` across segments, `?` single character,
`{a,b}` alternatives. Paths are normalized to forward slashes without `./`.

## Project memory (`dirgha memory project ...`)

A bounded, path-scoped store at `.dirgha/memory/project-memory.jsonl`
(separate from the global `~/.dirgha/memory` store):

```bash
dirgha memory project add "Use strict mode" --path 'src/**' --tag ts [--json]
dirgha memory project list [--path src/app.ts] [--limit 5] [--json]
dirgha memory project clear [--json]
```

Entries are JSONL records `{id, text, paths, tags, createdAt}`. Defaults:
`maxEntries: 200`, `maxTextChars: 2000`, `maxBytes: 262144`; oldest entries are
evicted first. An entry with no `--path` defaults to `**`. Corrupt JSONL lines
and duplicate ids fail closed with an explicit error.

## Not yet wired

- Card/rule/project-memory attachment is available through the CLI commands and
  library helpers above; the interactive agent loop does not yet auto-inject
  them into the system prompt.
- The wiki is built on demand (`dirgha wiki build`); there is no file watcher.
- Symbol/import extraction is heuristic static parsing for TS/JS/Python only.
