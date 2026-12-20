# Context compaction v2 and the anchored progress ledger

Long sessions need a context-reduction step that does not erase the task's
anchor. Compaction v2 pairs a structured summary with a schema-validated
`progress.json` ledger so a fresh agent can resume from summary + ledger
alone.

## Anchored progress ledger

- **Location:** `~/.dirgha/progress/<sessionId>/progress.json` (atomic
  write: temp file + rename). Callers/tests may pass an explicit path via
  `ProgressLedgerTracker.open({ sessionId, path })`.
- **Schema version:** `version: 1` (constant
  `PROGRESS_LEDGER_VERSION`). Loading rejects malformed JSON, missing or
  wrongly typed fields, unknown artifact actions, and any unknown version
  with `ProgressLedgerValidationError`.
- **Fields:** `version`, `sessionId`, `goal`, `constraints`, `decisions`
  (`{ turn, summary }`), `artifacts` (`{ path, action, turn }` with action
  `created | modified | deleted | read`), `nextStep`, `openQuestions`,
  `revision`, `updatedAt`.
- **Deterministic updates:** `runAgentLoop` observes user text (goal and
  constraint lines such as `Goal:`, `Constraint:`, `Must`, `Never`,
  `Do not`, `Only`, `Without`), assistant text (`Decision:`, `Next:`,
  `Open question:`, `Question:`, `TBD:`), and tool results (`fs_write`,
  `fs_edit`, `transactional_write`, delete tools) via
  `applyTurnObservation`. No model call is involved. Re-applying the same
  observation does not change the revision.
- **Restart:** `ProgressLedgerTracker.open` reloads the existing file and
  rejects a `sessionId` mismatch, so an interrupted session keeps its
  goal/constraints/decisions/artifacts/next-step/open-questions.

## Compaction v2 contract

`maybeCompact` / `manualCompact` / `createCompactionTransform` share one
contract across threshold, overflow, and manual `/compact` paths:

1. Every system prompt message is preserved verbatim.
2. Tool definitions are never mutated; the result records a SHA-256
   `toolSchemaDigest` of the canonical tool schema, and the agent loop
   continues to pass the same `tools` array to the provider.
3. Older turns are replaced with a synthetic user message containing the
   provider summary **and** the rendered `<progress_ledger>` block
   (goal, constraints, decisions, artifacts, next step, open questions).
   If the caller supplies no ledger, one is derived deterministically
   from the transcript.
4. When the summariser fails, the fallback still injects the anchored
   ledger block and truncates large tool results — never a prose-only
   summary.
5. Token accounting returns `tokensBefore`, `tokensAfter`, `tokensSaved`,
   and `trigger` (`threshold | overflow | manual`). The session JSONL
   `compaction` entry records the trigger, token counts, tool-schema
   digest, and ledger snapshot.
6. `buildResumeContext({ systemPrompt, summary, ledger, tools })` builds
   the minimal fresh-agent context from summary + ledger alone.

## Manual paths

- REPL `/compact` calls `manualCompact` with the live history, current
  model provider, tool schema, and ledger snapshot, then rewrites the
  in-memory history and returns the token delta.
- `dirgha compact [sessionId]` loads/validates the session ledger (failing
  closed on malformed/unknown version), elides older tool/thinking
  payloads offline, and appends a `manual` compaction entry carrying the
  ledger and token accounting.

## Honest limits

- The offline `dirgha compact` subcommand prunes session messages and
  appends the compaction marker; it does not rewrite prior JSONL lines.
- Constraint/decision/open-question extraction is marker-based and
  deterministic; callers that need richer semantics can pass a seeded
  ledger or extend observations explicitly.
- The ledger is local session state; cross-surface sync with control-plane
  run checkpoints is not part of this slice.
