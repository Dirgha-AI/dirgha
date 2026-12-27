# CLI memory and skill growth

<!-- evidence: src/cli/slash/__tests__/curator.test.ts src/context/__tests__/memory-library-read-gate.test.ts src/context/__tests__/memory-skills.test.ts -->

Dirgha supports a project memory file, opt-in cross-session auto-memory,
skill distillation from sessions, and a memory curator.

## Project memory file

At boot, Dirgha walks up from the working directory looking for the first
project memory file in this precedence order:

1. `DIRGHA.md`
2. `CLAUDE.md`
3. `AGENTS.md`

The nearest directory wins; within a directory the order above applies. The
selected file is injected into the system prompt as `<project_primer>` and
capped at 8 KB. This is compatible with repositories that already keep
`AGENTS.md` or `CLAUDE.md` instructions.

Read and append it from the CLI or REPL:

```bash
dirgha memory project path
dirgha memory project show
dirgha memory project append "- Run focused tests before committing."
```

```
/memory project show
/memory project append "- Run focused tests before committing."
```

When no project memory file exists, `append` creates `AGENTS.md` in the
current directory. Existing files are appended to, never overwritten.

## Opt-in auto-memory across sessions

Every recorded note passes the same persisted-instruction gate as memory
store writes (`src/context/memory-content-guard.ts`, which reuses the skill
scanner). A note that carries an injected instruction is refused with
`reason: "refused"`, a poisoned batch makes `writeAutoMemoryEntries` throw
`MemoryContentRefusedError`, and neither creates a file. Benign notes are
stored unchanged.

Auto-memory is **off by default**. Enable it in `~/.dirgha/config.json`:

```json
{ "autoMemory": true }
```

or for one environment with `DIRGHA_AUTO_MEMORY=1`. `DIRGHA_AUTO_MEMORY=0`
forces it off.

When enabled, each completed turn records a compact note under
`~/.dirgha/auto-memory/<project-key>.md` (keyed by the resolved working
directory). A fresh session in the same project loads the notes into the
system prompt as `<auto_memory>`. On load the notes are redacted and scanned
again: a note that carries an injected instruction (for example after a hand
edit of the file) is dropped and reported by rule id instead of being
replayed, and the file on disk is left in place. Consecutive duplicate notes
are collapsed and the file keeps the newest 100 entries.

When disabled, reads return nothing and writes are no-ops: no auto-memory
directory or file is created.

## Reading persisted memory through the content gate

Automatic prompt assembly is not the only way a poisoned note comes back.
Operator reads run the same read-time gate (`src/context/memory-content-guard.ts`):
`dirgha memory show|list|search`, `/memory show|list|search`, the keyed
`load`/`search` API, `/curator`, and `dirgha ledger tail|search|show`. Each
surface redacts the content it is about to display, scans the exact fields it
would print, and withholds an entry that trips the scanner. The drop report on
stderr names rule ids and counts only; the note text and any secret it carried
are never echoed. Files are never rewritten by a read: `memory show` exits
non-zero, list/search omit the entry, keyed `load` returns `null`, and the
curator leaves withheld entries out of its plan.

The exported library read APIs apply the same gate by default:
`readLedger`, `searchLedger`, `searchLedgerRanked`, `readDigest`,
`createLedgerStore().read/search`, `readAutoMemoryEntries` (and the sync
form), `createMemoryStore()`/`FileMemoryStore` `list`/`get`/`search`/
`searchHits`, and keyed `list`. They return redacted content and drop poisoned
entries (a digest whole), reporting rule ids and counts only. Raw reads are
explicit `...Trusted` helpers (`readLedgerTrusted`, `readDigestTrusted`,
`readAutoMemoryEntriesTrusted`, `listTrusted`/`getTrusted`/`searchTrusted`,
and the matching ledger search helpers) reserved for internal callers: write
checks, curation, the memory index rebuild, and the CLI displays that run the
display gate themselves.

Persisted session and compaction reads run the same gate: `Session.replay`/
`replayAll`/`messages`, the `/resume` picker title, the SQLite snapshot and
chat-history search. A poisoned message or title is withheld whole; a
compaction entry keeps its threshold metadata and loses its summary and
anchored ledger together. Raw session reads are `replayTrusted`,
`replayAllTrusted`, `messagesTrusted`, `dbReadSnapshotTrusted` and
`dbSearchChatsTrusted`; they exist for reconcile (JSONL is the source of
truth), fork/clone, checkpoint rewind, metadata-only readers and the explicit
`--no-redact` archival export. Prompt assembly (`/resume`, REPL, Ink TUI,
headless run, daemon) loads through the gated `messages()`.

## `/learn` — distill a skill

`/learn` turns a session transcript or fixture into a standard skill
directory that the existing loader discovers:

```
/learn <name> [description]
/learn <name> --from <json|jsonl|text-file>
/learn <name> --session <id>
/learn <name> --description "<text>" --keywords a,b [--user] [--force]
```

Project scope writes `.dirgha/skills/<name>/SKILL.md`; `--user` writes
`~/.dirgha/skills/<name>/SKILL.md`. The generated file has loader-compatible
frontmatter (`name`, `description`, `version`, `platforms`,
`triggers.keywords`) and a body with when-to-use, steps, notes and
verification sections.

The shipped offline fixture `datasets/eval/skill-learn.json` covers the skill
loop: proposal, frontmatter validation, duplicate rejection, versioning,
scoring, archival, failure-derived skills and promotion gating. Its committed
outputs under `datasets/eval/fixtures/skill-learn/good/` are run through the
eval harness by `src/skills/__tests__/learn.test.ts` and by the offline eval
gate (`scripts/run-eval-ci.mjs`):

```bash
npx vitest run --config vitest.offline.config.ts src/skills/__tests__/learn.test.ts
```

## `/curator` — prune and merge memory entries

```
/curator                         Preview prune/merge (dry run)
/curator --apply                 Apply the previewed changes
/curator --scope store|auto|all  Limit which memory surface is curated
```

`/curator` inspects the long-term memory store at `~/.dirgha/memory` and the
project auto-memory file. It removes empty entries and merges duplicates
(matching normalized body, title or description), preserving unique body
lines and keeping the newest entry. The default is a dry-run preview; files
are only modified when `--apply` is passed. Entries withheld by the content
gate are not planned, merged or removed; an auto-memory apply is skipped
while withheld entries remain on disk.

## Tests

```bash
npx vitest run --config vitest.offline.config.ts \
  src/context/__tests__/memory-skills.test.ts \
  src/context/__tests__/memory-library-read-gate.test.ts \
  src/skills/__tests__/learn.test.ts \
  src/cli/slash/__tests__/curator.test.ts \
  src/redteam/__tests__/memory-operator-read.test.ts
npx tsc --noEmit -p tsconfig.json
```
