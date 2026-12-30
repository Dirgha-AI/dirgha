# Browser recording

<!-- evidence: src/tools/__tests__/browserProof.test.ts -->

Deterministic, redacted browser action sequences stored alongside browser
proof manifests, plus a pure (non-executing) replay validator.

## Format

Each redacted action is one record inside a proof manifest
(`~/.dirgha/browser-proof/<id>.json`):

```json
{
  "id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb92",
  "sessionId": "sess-1",
  "action": "content",
  "url": "https://example.test/next",
  "title": "Example",
  "path": "",
  "createdAt": "2026-12-16T10:00:02.000Z",
  "recordingId": "3f6d1c2e-0000-4000-8000-000000000001",
  "recordingVersion": "browser-recording/1",
  "actions": [
    { "seq": 1, "action": "goto",  "url": "https://example.test/start", "at": "2026-12-16T10:00:00.000Z" },
    { "seq": 2, "action": "click", "selector": "#go", "at": "2026-12-16T10:00:01.000Z" },
    { "seq": 3, "action": "content", "url": "https://example.test/next",
      "contentLength": 11, "contentHash": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
      "at": "2026-12-16T10:00:02.000Z" }
  ]
}
```

Recording fields (all optional for backward compatibility):

| Field | Meaning |
|---|---|
| `recordingId` | Safe id grouping one sequence. Generated on the first browser action and reused until `close` (or session change). |
| `recordingVersion` | `"browser-recording/1"`. Required on manifests that carry `actions`. |
| `actions` | Redacted records, `seq` starting at 1 and incrementing by 1, capped at 200. |

An action record is `{ seq, action, url?, selector?, at, contentLength?, contentHash? }`
where `action` is one of `goto | click | screenshot | content | close` and `at`
is an ISO-8601 timestamp.

Old manifests without `recordingId`/`recordingVersion`/`actions` remain valid.
New manifests with `actions` are rejected by `validateBrowserProof` if the
sequence is malformed (bad `seq`, disallowed action, body-bearing keys, …).

## How recording works

The browser tool (`src/tools/browser.ts`) keeps one in-memory recording per
session:

1. Starts lazily on the first **successful** action (`goto`, `click`,
   `screenshot`, `content`, or `close`).
2. Appends every successful action, redacted, to the sequence.
3. Snapshots the sequence into proof manifests written on `screenshot`,
   `content`, and `close`. `close` also ends the recording; the next action
   starts a fresh `recordingId`.
4. Caps at 200 actions — further actions in the same session are still
   executed, they just are not appended.

Action results returned to the caller do not change; recording is
best-effort and never fails an action.

## Privacy limits

Recordings are transcripts of *what the agent did*, not of what the page
contained. By default a recording never stores:

- page bodies, HTML, or text content — `content` stores only
  `contentLength` (character count) + `contentHash` (SHA-256 hex);
- URL query strings, fragments, or userinfo — URLs are reduced to origin +
  path on write, and non-`http(s)` URLs are dropped;
- click text — text-based clicks record no selector text at all;
- cookies, auth headers, authorization material, or secrets — any
  selector mentioning secret-bearing keywords (`password`, `token`,
  `api-key`, …) or shaped like a Bearer / API-key / JWT token is stored
  as `"[redacted]"`;
- anything beyond 500 characters in a selector.

Redaction is applied twice: once when the record is created
(`appendRecordingAction`) and again when a manifest is built
(`createBrowserProof` re-redacts caller-supplied actions), so a secret-
bearing value cannot reach disk through either path. The legacy
top-level `contentPreview` field (truncated page text, ≤ 1000 chars) is
unchanged for backward compatibility and is separate from action records.

## Replay semantics

`validateRecordingReplay()` (`src/tools/browserProof.ts`) validates a
recording without executing anything — no Playwright, no network, no
filesystem. It checks:

- `seq` continuity starting at 1;
- only allowed actions (`goto`, `click`, `screenshot`, `content`, `close`);
- URLs are `http(s)`, carry no userinfo, and no secret-like query params;
- `goto` records carry a URL; `content` records carry length + hash and
  no other action carries them;
- timestamps are valid and non-decreasing;
- no body-bearing (`body`, `html`, `content`, `contentPreview`, …) or
  unknown fields, and no selector / string field containing token-shaped
  secrets;
- at most 200 actions.

It returns `{ ok, digest, errors }` where `digest` is a deterministic
SHA-256 hex over the canonical recording JSON (fixed key order:
`action, at, seq` first, then optional fields). The digest is stable across
key reordering, so comparing digests detects tampering (dropped,
reordered, or edited actions change it) without re-executing anything.
Replay never re-runs the browser; a future executor would navigate again
from these records and compare the live digests.

## Future integration

- `app_server/browser_proof.py` currently ignores unknown manifest fields
  (it rebuilds manifests from known keys), so recordings are invisible to
  the current read API without breaking it. Surfacing `recordingId`,
  `actions`, and the replay digest is a follow-up.
- The digest is designed to compare against receipts and evidence bundles
  from other tools; no receipt format changes are included here.
- True replay execution (re-running `goto`/`click` from a recording) is
  explicitly out of scope: this milestone records and validates the
  sequence offline.

## Tests

`src/tools/__tests__/browserProof.test.ts` — pure unit tests, no
Playwright or network: old-manifest compatibility, action
recording/redaction/cap, replay validation, tamper detection, and no-secret-
leakage checks.

```bash
npx vitest run src/tools/__tests__/browserProof.test.ts
```
