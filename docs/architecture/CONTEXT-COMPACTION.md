# Context compaction v2 and the anchored progress ledger

<!-- evidence: src/context/__tests__/compaction.test.ts -->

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
   ledger block and pinned task anchors, and truncates large tool results
   with both ends preserved — never a prose-only summary.
5. Token accounting returns `tokensBefore`, `tokensAfter`, `tokensSaved`,
   and `trigger` (`threshold | overflow | manual`). The session JSONL
   `compaction` entry records the trigger, token counts, tool-schema
   digest, ledger snapshot, pinned anchors, and whether the summary was
   salvaged from a length stop.
6. `buildResumeContext({ systemPrompt, summary, ledger, tools })` builds
   the minimal fresh-agent context from summary + ledger alone.

## Pinned verbatim task anchors

- The first user instruction on the current path (the task statement) is
  pinned verbatim, up to 8000 characters, and prepended to the compacted
  summary inside a `<pinned-user-instructions>` block.
- Up to four anchors are kept across compaction generations. Later
  compactions parse the block out of the previous summary and carry it
  forward; mid-session user messages are covered by the summary's
  `<all_user_messages>` section instead of being pinned.
- Each anchor is length-delimited (`<instruction chars="N">` followed by
  exactly N characters and a closing tag), so an instruction containing
  reserved markup such as `<instruction>` or `</pinned-user-instructions>`
  round-trips verbatim instead of being dropped or truncating the block.
  Summaries written by the earlier unversioned `<instruction>...</instruction>`
  format are still read as a fallback and rewritten length-delimited on the
  next compaction. Texts over the size cap are excluded. Anchors are also
  injected on the fallback path when the summariser fails, so the task
  statement survives even a failed summarisation.
- `CompactionResult.pinnedAnchors` and the session `compaction` entry record
  the anchors; `summarySalvaged` records a salvaged summary.

## Tool-result serialization boundary

Tool output carries actionable information at both ends: status lines and
persisted-output paths at the head, test summaries, compiler errors and
closing tags at the tail. Head-only truncation creates false verification
after compaction. `serializeToolResult` keeps head 2000 + tail 500 with a
single `[...truncated N chars...]` marker, aligns the tail to a line boundary
within a bounded 200-character backward window, and passes results of 2500
characters or fewer through untouched. Both the summariser transcript and the
fallback truncation path use it.

## Output-budget-derived reserve

The reserve is the room the next answer needs. When no explicit reserve is
configured, `deriveReserveTokens` derives it from the model's output budget
plus a 2048-token safety margin, capped at 25% of the context window; any
reserve is clamped to 50% of the window so the threshold stays reachable.
`resolveCompactionThreshold` returns `thresholdTokens = contextWindow -
reserveTokens`. `summarizationMaxOutputTokens` bounds summary output by a
16384-token ceiling, 80% of the reserve, and the model's own output cap.
`createCompactionTransform` accepts `maxOutputTokens`, `reserveTokens` and
`maxSummaryTokens`; with no `maxOutputTokens` a small window still resolves
to the historical 75% threshold. Production callers (one-shot CLI, REPL and
Ink TUI) spread `compactionBudgetFor(modelId)` from
`src/intelligence/prices.ts`: the model's context window plus its
output-token capability (`maxOutputFor`: models.dev cache, then the price
catalogue's `maxOutput`, then `DEFAULT_MAX_OUTPUT = 8192` when the model is
unknown), so the reserve is never derived from a zero budget.

## Truncated-summary salvage

A summariser that stops on the token cap used to be rejected outright, which
can deadlock a session at the context wall. `resolveSummarization` accepts a
length-stopped summary that still carries at least 500 usable characters
after dropping its trailing partial section, appends a truncation note, and
marks the result `summarySalvaged: true`. Because the summariser prompt asks
for a `<state_snapshot>` XML document, the salvage path tokenises the XML
(skipping comments, CDATA, processing instructions and declarations), bounds
the output to the last complete section element and closes the root element;
a partial final element is never kept, markup-looking text inside a comment
or CDATA cannot move the boundary, and a truncation with no complete section
(or inside the scratchpad) falls back instead. A Markdown-formatted response
falls back to dropping its trailing `## ` section. A tool call inside a
summary is still rejected (a summary is text, never an action), and a
fragment below the minimum falls back to the ledger/truncation path.

## Summary prompt sections

The summariser prompt asks for `<all_user_messages>` (verbatim, preserving
security-relevant instructions), `<files_and_code_sections>` (READ/MODIFIED
with how each file changed) and `<next_steps>` (with a verbatim quote of the
current task), and tells the model to preserve those lists from a previous
summary and append new entries.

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
