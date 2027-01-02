# Session tree, export and sharing

<!-- evidence: src/cli/subcommands/__tests__/sessions.test.ts -->

Sessions live in `~/.dirgha/sessions/<id>.jsonl` as append-only JSONL logs.
That file is the source of truth: the SQLite mirror under `~/.dirgha/dirgha.db`
is a derived view, and `dirgha resume` replays the JSONL.

## Lineage

A forked or branched child records a `branch` entry in its own log:

```json
{ "type": "branch", "ts": "2026-12-19T20:35:55.000Z", "parentId": "<parent-id>", "name": "fix" }
```

- A session's parent is the `parentId` of its **last non-self** `branch` entry.
- The parent log also gets a marker entry whose `parentId` is the parent
  itself. Self-referential entries are ignored so a marker never becomes a
  parent link.
- A **clone** copies the transcript without a parent link, so it appears as a
  root. That is intentional: it has no inherited lineage.
- A session whose recorded parent file no longer exists is shown at the root
  with an `orphan` flag (the missing id stays visible).
- A parent cycle is cut deterministically (ids are walked in sorted order)
  and every session in the cycle is flagged `cycle`.
- Siblings are ordered by creation time, then id, so repeated runs render
  identically.

## Tree view

```bash
dirgha sessions tree          # glyphs, status, age, messages, tokens, cost
dirgha sessions tree --json   # nested JSON with the same derived fields
dirgha sessions jump 3        # inspect entry #3 (also accepts id or prefix)
```

Inside the REPL:

```text
/session tree
/session jump 3
/session jump <id-or-prefix>
```

Each line shows the session id (shortened for display), its title or branch
name, a status, message count, token total, accumulated cost and age:

```text
● 4f8a2c1d9e0b  Root task  [idle]  12msg  48.2ktok $0.1200  3h
├─ ● 91b0c7a2e5d4  fix parser  [active]  4msg  12.0ktok  5m
│  └─ ● 0c3d5e6f7a81  (deeper)  [idle]  2msg  3.1ktok  1h
└─ ● 77aa10bb2cc9  docs pass  [stale]  8msg  20.4ktok  9d
```

Status is derived, never stored: `empty` (no messages), `active` (updated in
the last 15 minutes), `idle` (last 7 days), `stale` (older). `◆` marks the
current session in the REPL; `●` marks every other entry.

## Export matrix

`dirgha sessions export` writes a bundle directory containing every format for
the selected sessions:

| Selection | Flag | Sessions included |
|---|---|---|
| single | `--selection single` (default) | the resolved session |
| subtree | `--selection subtree` | the session and all descendants, parent first |
| all | `--selection all` | every session, tree order (id may be omitted) |

```bash
dirgha sessions export <#n|id|prefix> --out ./bundle
dirgha sessions export --selection all --out ./bundle-all
```

Per session the bundle contains:

- `<id>.jsonl` — the raw log copied byte-for-byte (lossless; a partial
  trailing line from a crash is preserved and ignored by replay/import).
- `<id>.html` — a self-contained monospace transcript: inline CSS, no
  scripts, no external assets. Every piece of transcript text is escaped.
  Thinking, tool calls and tool results are folded with native
  `<details>` elements.
- `manifest.json` — file hashes and fidelity metadata.

Single-session streaming (no manifest):

```bash
dirgha sessions export <id> --stdout --format jsonl
dirgha sessions export <id> --stdout --format html
dirgha sessions export <id> --stdout --format json
```

`json` is the native `{ id, entries, messages }` document used by
`dirgha export-session`; `jsonl` and `html` are the new matrix formats.

## Manifest and fidelity

```json
{
  "format": "dirgha-session-bundle",
  "version": 1,
  "createdAt": "2026-12-20T00:00:00.000Z",
  "selection": { "kind": "subtree", "rootId": "root-a" },
  "fidelity": {
    "entriesSha256": "sha256 of canonical JSONL (one JSON.stringify per parsed entry, newline-joined)",
    "roundTrip": "the exported JSONL, parsed through import-session, reproduces the same entries"
  },
  "sessions": [
    {
      "id": "root-a",
      "parentId": null,
      "title": "Root task",
      "jsonl": { "file": "root-a-4f8a2c1d.jsonl", "bytes": 4210, "sha256": "…", "entries": 37 },
      "html": { "file": "root-a-4f8a2c1d.html", "bytes": 18220, "sha256": "…" },
      "entriesSha256": "…"
    }
  ]
}
```

`entriesSha256` hashes the canonical entry stream, not the file bytes, so it
states what an import must reproduce. Round-trip is:

```bash
dirgha import-session ./bundle/<id>.jsonl   # accepts JSON or JSONL
# replay must equal the exported entries; compare entriesSha256
```

Verify a bundle at any time:

```bash
dirgha sessions verify ./bundle
```

Verification re-reads every file named by the manifest, checks byte size and
SHA-256, re-parses the JSONL, and checks the entry count and canonical entry
hash. Tampering, truncation and missing files are reported per file.

## Share bundle

```bash
dirgha sessions share <#n|id|prefix> --out ./handoff.json
dirgha sessions share <id> --selection subtree --out ./handoff.json
dirgha sessions verify ./handoff.json
```

A share file is one JSON document:

```json
{
  "format": "dirgha-session-share",
  "version": 1,
  "createdAt": "…",
  "manifest": { "…": "same manifest as a bundle directory" },
  "files": { "<name>.jsonl": "raw log text", "<name>.html": "rendered transcript" }
}
```

The manifest hashes apply to the embedded file text, so a recipient can verify
the handoff without trusting the transfer channel. Hashes provide integrity,
not authenticity: they catch corruption and accidental edits, not a sender who
recomputes them.

**Upload is not implemented.** `share` only writes a local file. Publishing a
bundle to a registry or cloud location is owner-gated infrastructure; no
network upload, account lookup or remote storage is performed by this command.

## Privacy

Exports contain the full transcript, including tool output, file contents and
anything a model quoted. HTML escaping prevents markup injection; it is not
redaction. Review a bundle before sharing it, and treat share files as plain
text secrets.

## Desktop handoff bridge

CLI and Desktop keep separate stores (`~/.dirgha/sessions/<id>.jsonl` and the
Desktop's `deepcode.sqlite3`), and the `dirgha.session-handoff/1` JSON file is
the bridge between them:

- **Desktop → CLI**: the Desktop writes a handoff bundle whose messages carry
  `text` instead of `content`. `dirgha import-session <file>` normalises every
  message (`content` may be a string, a block list, a single block or a bare
  `text` field) before writing it to the store, so `dirgha resume <id>`
  continues the Desktop conversation. Legacy session files written before the
  normaliser are repaired on read.

Every headless `dirgha ask` run now persists its session to the shared JSONL
store before the model call and appends each assistant/tool message as it
completes, so a killed run is resumable with `dirgha resume <id>` (or
`dirgha ask --resume <id> "<prompt>"`) and appears in `dirgha history`.

In the Desktop, "Save .json" opens the native save dialog (defaulting to the
Downloads folder) and reports the chosen path instead of writing into the app
install directory.
