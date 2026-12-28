# Deterministic replay, fixture evals and memory policy

<!-- evidence: scripts/__tests__/run-eval-ci.test.mjs src/cli/subcommands/__tests__/eval-fixtures.test.ts src/cli/subcommands/__tests__/memory-policy.test.ts -->

This slice covers three linked guarantees for offline agent verification:

1. a recorded run can be replayed through the real agent loop with an
   injected clock and RNG and produce byte-identical output;
2. a small fixture eval suite turns replay results into a deterministic
   pass/fail report usable as a prompt or agent-change gate;
3. long-term memory writes are opt-in by default and redact secrets and PII
   before anything reaches disk.

Everything described here runs offline: no provider socket, model key or
real tool execution is involved.

## Deterministic runtime

`src/kernel/runtime.ts` defines `RunRuntime` (`now()`, `iso()`, `random()`,
`id(prefix?)`). `createSystemRuntime()` is the default used by interactive
and daemon runs. `createDeterministicRuntime({ startMs, stepMs, seed })`
advances the clock by `stepMs` on every read and draws random values/ids from
a seeded PRNG.

`runAgentLoop` and `createAgentLoopExecutor` accept `runtime?: RunRuntime`.
All loop timestamps, turn ids, tool durations, trajectory step timestamps and
the executor's run/session id go through that runtime, so the same fixture
and seed replay byte-identically across runs.

## Run-trace fixtures

`src/eval/run-fixture.ts` records and replays one agent-loop run.

Fixture shape (`schemaVersion: 1`):

- `id`, `model`, `provider`
- `runtime: { startMs, stepMs, seed }`
- `task: { id, prompt, system?, maxTurns? }`
- `turns`: one entry per provider call with the exact request snapshot
  (`model`, `messages`, optional `tools`) and the provider events yielded
- `toolResults`: recorded results in call order (`name`, `input`, `content`,
  `isError`, optional `metadata`)
- `expected`: recorded outcome (`ok`, `reason`, `usage`) and a canonical
  SHA-256 digest of the result + trajectory

API:

- `recordRunFixture(input)` runs the real loop with a scripted provider/tool
  executor and returns a validated fixture.
- `saveRunFixture(path, fixture)` / `loadRunFixture(path)` persist and
  validate JSON.
- `replayRunFixture(fixture)` serves the recorded provider stream and tool
  results through the loop with the fixture runtime and checks the request,
  tool call and output digest.
- `serializeReplayOutput(output)` gives deterministic JSON text.

Failure modes use named errors:

- `ReplayDriftError` (`kind: 'provider' | 'tool' | 'output'`) for provider
  request/response drift, tool call drift, or output digest drift.
- `ReplayFixtureError` for malformed fixtures, invalid recording input or
  duplicate fixture task ids.

Example:

```ts
const fixture = await recordRunFixture({
  id: 'read-file',
  model: 'fixture-model',
  task: { id: 'task-1', prompt: 'read a.txt' },
  turns: [
    [
      { type: 'toolcall_start', id: 'call-1', name: 'fs_read' },
      { type: 'toolcall_end', id: 'call-1', name: 'fs_read', input: { path: 'a.txt' } },
    ],
    [{ type: 'text_delta', delta: 'read it' }, { type: 'text_end' }],
  ],
  toolResults: [
    { name: 'fs_read', input: { path: 'a.txt' }, content: 'file body' },
  ],
});
await saveRunFixture('fixtures/read-file.json', fixture);
```

## Fixture eval gate

`src/eval/fixture-suite.ts` exposes `runFixtureEvalSuite(fixtures, options)`.
It replays each fixture sequentially through the existing `runEvalSuite`
runner, using a deterministic report clock (default: the first fixture's
runtime start), and asserts that the replay matches the recorded
`ok`/`reason`/`usage`. A drift makes that task fail with
`replay drift: ...`; the report is deterministic JSON.

Options:

- `suiteName`, `model`
- `baseline?: EvalReport` and/or `policy?: GatePolicy` to apply
  `evaluateGate` over the fixture report (for example `{ minTotal: 1 }` or a
  named preset)
- `now?: () => number`

The result contains `report`, `trajectories`, optional `gate`, `pass` and
`reportJson`. `pass` is true only when every fixture matched and any gate
passed.

CLI:

```sh
dirgha eval fixtures fixtures/*.json --json
dirgha eval fixtures fixtures/*.json --out report.json
dirgha eval fixtures fixtures/*.json --baseline baseline-report.json --preset smoke
```

Exit code is `0` when all fixtures match and the gate passes, `1` otherwise,
and `2` for bad usage. The command lazily imports the fixture modules so the
pure `eval` commands stay light.

## Memory policy

Before this change every memory write path (`/memory add`,
`dirgha memory add`, keyed store saves) wrote directly to
`~/.dirgha/memory` with no gate and no scrubbing.

`src/context/memory-policy.ts` changes the default:

- `memory.writes` defaults to `false`; `DIRGHA_MEMORY_WRITES=1` (or
  `true`/`yes`/`on`) opts in.
- `memory.redact` defaults to `true`; `DIRGHA_MEMORY_REDACT=0` or
  `memory.redact: false` explicitly disables scrubbing.
- Environment variables take precedence over config, which takes precedence
  over defaults.
- Blocked writes throw `MemoryWriteBlockedError` (CLI prints the opt-in hint
  and exits non-zero).
- Redaction runs the shared secret redactor (`sk-` keys, GitHub/Slack/Stripe
  tokens, JWTs, bearer/basic auth, URL credentials, cookies, AWS keys,
  assignments such as `password=...`, PEM private keys) and then PII
  patterns (email, SSN, card-like numbers, grouped 12-digit national ids,
  phone numbers), replacing matches with `[REDACTED]`.
- After redaction, every persisted note is content-validated by
  `src/context/memory-content-guard.ts`, which reuses the shipped skill
  scanner. Auto-memory notes, ledger events and ledger digests are gated
  too. Any non-`allow` verdict refuses the write with
  `MemoryContentRefusedError` naming the rule ids only — the note text and
  any secret it carried are never echoed. There is no env bypass: the gate
  is enforced whenever writes are enabled.
- Reads of persisted memory are gated again. A note already on disk may
  predate the write gate or have been edited out of band, so the automatic
  context-assembly paths (`loadAutoMemoryContext` for auto-memory,
  `renderLedgerContext` for the ledger digest and replayed tail) redact the
  content and run the same scanner on the exact line that would be rendered
  (timestamp and ledger kind included) before it can reach a system prompt. A
  note that trips it is dropped (a ledger digest is dropped whole), the drop
  is reported on stderr with rule ids and counts only, and the file on disk
  is left untouched for the operator to inspect. Notes that pass are
  surfaced only in their redacted form.
- Operator reads run the same gate. `dirgha memory show|list|search`,
  `/memory show|list|search`, the keyed `load`/`search` API, `/curator`
  (store and auto-memory), and `dirgha ledger tail|search|show` all redact
  the content they are about to display and scan it first. A poisoned entry
  is withheld, the report names rule ids and counts only, and the file is
  never rewritten: `memory show` exits non-zero, list/search omit the entry,
  keyed `load` returns `null`, and the curator leaves withheld entries out of
  its plan (an auto-memory apply is skipped entirely while withheld entries
  remain on disk).
- The exported library read APIs are gated by default, not just the CLI.
  `readLedger`, `searchLedger`, `searchLedgerRanked`, `readDigest`,
  `createLedgerStore().read/search`, `readAutoMemoryEntries` (and its
  synchronous form), `createMemoryStore()`/`FileMemoryStore`
  `list`/`get`/`search`/`searchHits`, and the keyed `list` all redact then
  scan the fields they return. Poisoned entries are dropped (a digest whole),
  the report names rule ids and counts only, and the file is untouched.
  Explicit `...Trusted` helpers (`readLedgerTrusted`, `searchLedgerTrusted`,
  `searchLedgerRankedTrusted`, `readDigestTrusted`,
  `readAutoMemoryEntriesTrusted`, `listTrusted`/`getTrusted`/`searchTrusted`)
  are the only raw path; they exist for internal callers that must see disk
  as-is (write checks such as `remove`/`type`, curation, the memory index
  rebuild, and CLI displays that run the display gate themselves).
- Persisted session and compaction reads are gated too. `Session.replay`,
  `replayAll` and `messages` redact then scan every message, title and
  compaction summary; a poisoned message or title is withheld whole, while a
  compaction entry keeps its `keptFrom` threshold and token metadata and has
  its summary and anchored ledger withheld together.
  `SessionStore.listSummaries` gates the picker title, `dbReadSnapshot` gates
  the SQLite snapshot (a second persisted copy of the transcript, so it is
  gated as well as the JSONL tail) and `dbSearchChats` drops poisoned history
  rows. Reports
  name rule ids and counts only, and a read never rewrites the JSONL log or
  the database. Explicit raw helpers are `Session.replayTrusted`,
  `replayAllTrusted`, `messagesTrusted`, `dbReadSnapshotTrusted` and
  `dbSearchChatsTrusted`. `reconcile()` reads raw JSONL on purpose (the log is
  the source of truth for the SQLite mirror); fork/clone, checkpoint rewind,
  metadata-only readers (usage stats, model switch, `/status`, turn
  checkpoints) and archival export also use raw reads and are documented at
  their call sites. Prompt assembly (`/resume`, REPL, Ink TUI, headless run,
  daemon) loads through the gated `messages()`.
- `buildResumeContext` gates the rendered summary + ledger block before a
  resumed agent sees it: a poisoned block is withheld whole, reported by rule
  id, and replaced with a fixed notice. `maybeCompact`/`manualCompact` gate the
  summariser output before it is injected or persisted; a poisoned summary is
  treated like a summariser failure so the deterministic ledger/truncation
  fallback runs instead of re-injecting it.

The store gate applies to `upsert`, `remove`, `save` and `delete`; reads
(`list`, `get`, `search`, `load`, keyed `list`) work without opting in, but
they now pass through the content gate described above. The CLI and slash
command load config and resolve the policy before creating the store.

## Tests and verification

Targeted offline tests:

```sh
npx vitest run \
  src/eval/__tests__/run-fixture.test.ts \
  src/eval/__tests__/fixture-suite.test.ts \
  src/context/__tests__/memory-policy.test.ts \
  src/context/__tests__/memory.test.ts \
  src/context/__tests__/memory-library-read-gate.test.ts \
  src/context/__tests__/session-read-gate.test.ts \
  src/state/__tests__/db-read-gate.test.ts \
  src/redteam/__tests__/memory-poisoning.test.ts \
  src/redteam/__tests__/memory-retrieval-poisoning.test.ts \
  src/redteam/__tests__/memory-operator-read.test.ts \
  src/cli/subcommands/__tests__/eval-fixtures.test.ts \
  src/cli/subcommands/__tests__/memory-policy.test.ts
npx tsc --noEmit -p tsconfig.json
```

## Honest limits

- Fixtures cover provider responses, tool results and loop/trajectory
  timestamps; they do not snapshot arbitrary filesystem or network side
  effects. Tools are replaced by recorded results during replay.
- `ReplayDriftError` reports the first drift; it does not attempt to repair
  or rebase a drifted fixture. Re-record the fixture intentionally.
- Memory redaction is pattern-based and best-effort, not a guarantee against
  arbitrary free-form personal data; opting out of redaction is explicit.
- The read gate covers the automatic assembly paths (auto-memory and the
  ledger digest/tail), the operator read surfaces listed above, the exported
  library read APIs, and the persisted session/compaction reads
  (`Session.replay/replayAll/messages`, `SessionStore.listSummaries`,
  `dbReadSnapshot`, `dbSearchChats`, `buildResumeContext`, and the summariser
  output in `maybeCompact`). Explicit `...Trusted` helpers bypass it by design
  and are for internal callers only. The detector is the shipped heuristic
  skill scanner: it catches known instruction patterns, not every possible
  injection. Content that never passes through a gated surface (for example a
  tool or script that reads the JSONL/markdown file directly from disk) is
  outside its reach; the gate is applied at the API and CLI boundaries, not at
  the filesystem. The low-level parsers `parseSessionEntries` and
  `streamJsonl` stay raw; display code using them (session tree titles,
  export) gates what it prints.
- Dropping is all-or-nothing per item. A message, title, ledger entry, memory
  note or auto-memory note that trips the scanner is withheld whole; a digest
  is dropped whole. A compaction entry keeps its threshold/accounting metadata
  and has its summary and anchored ledger withheld together. The gate does not
  try to salvage a partially poisoned item.
- Gated reads return redacted content, not the on-disk bytes, so a default
  export is not byte-lossless. `--no-redact` on the export commands is the
  explicit private-archive opt-out.
- `reconcile()` mirrors raw JSONL into SQLite, so a poisoned message stays in
  both stores (gated on read) instead of being deleted. The gate is a read
  filter, not a quarantine or cleanup tool. Non-content metadata (usage,
  model changes, branch/checkpoint links, system events) is not scanned; it is
  not replayed as prompt text. The progress ledger at
  `~/.dirgha/progress/<id>/progress.json` has its own write path and is outside
  this gate.

## Suite gate and evidence

`datasets/eval/` now carries seven suites (`regression-smoke`,
`governed-workflows`, `skill-learn`, `security-plane`, `redteam-gate`,
`memory-poisoning`, `gateway-injection`) with deterministic fixture trees under
`datasets/eval/fixtures/`. The two newest suites re-derive the memory read gate
and the gateway scanners from the shipped `dist/` modules, so they fail when the
code under test drifts.
`node scripts/run-eval-ci.mjs` scores each suite against pinned thresholds,
writes `eval-ci-report/report.json`, and with `--evidence` records the same
artifact under `docs/validation/evidence/`.
The artifact names the git commit, the seed and a verdict-only `runHash`, so
two runs with the same seed are byte-identical. CI runs the same command with
`--seed 0` and uploads the artifact; a planted `--fixture regressed` run must
fail every suite (see `scripts/__tests__/run-eval-ci.test.mjs`).
