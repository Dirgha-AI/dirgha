# Context compaction

Long CLI sessions eventually exceed a model's context window. Dirgha keeps a
session running by measuring the context, compacting older turns into an
honest summary before the next model call, and recovering once from a
provider context-length error. Nothing is hidden: the transcript keeps a
`[Compacted summary of earlier turns]` marker and the session log records
every compaction.

## Token accounting

`src/context/token-budget.ts` estimates the active context:

- `createTokenEstimator({ tokenizer?, messageOverhead? })` returns an
  estimator with `count`, `countMessage`, `countMessages` and `measure`.
  The default tokenizer is the kernel heuristic (~4 characters per token);
  tests and future exact tokenizers inject their own deterministic
  `Tokenizer`.
- `measure(messages)` breaks the total down into text/thinking
  (`messages`), tool arguments (`toolInputs`), tool results
  (`toolOutputs`), system tokens, message count, tool-output count and the
  unique file paths referenced by tool calls (`filePaths`).
- `renderContextStatus(measurement, contextWindow)` produces the one-line
  status shown after each turn:
  `ctx ~12.3k/128.0k (10%) · 42 msgs · 3 tool out · 2 files`.

## Automatic compaction

The REPL, the Ink TUI and `dirgha resume` pass a `contextTransform` to the
agent loop. Before every model call it measures the history and, at the
effective trigger, calls `maybeCompact`. The trigger is the lower of 75% of
the active model's window and `compaction.triggerTokens`
(`resolveCompactionTrigger`), so a small-window model never overflows while a
large-window model can still be compacted earlier:

1. Messages are split into system, pinned, recent (`preserveLastTurns`
   user turns) and historical.
2. Historical messages are summarised by the summary model into a
   `<state_snapshot>`, with a verification pass; the summary marker and a
   short acknowledgement replace them.
3. If summarisation fails, large tool outputs are truncated instead and a
   `compaction_failed` entry is logged.
4. The trigger is inclusive: a history exactly at the threshold compacts.

The first user turn is pinned by default, so the original task survives
compaction. `src/cli/config.ts` controls `compaction.preserveLastTurns`.

## Overflow recovery

If a provider rejects a request because the input is too long, the agent
loop compacts and retries **once**:

- the retry only happens when compaction actually reduced the estimated
  token count;
- a second context-length error in the same turn is surfaced as a normal
  error (no silent retry loop);
- the recovery budget re-arms only after a successful model call.

## Manual `/compact`

```
/compact                      preview kept / dropped messages
/compact preview [text]       preview with extra instructions
/compact run [text]           apply, folding text into the summary prompt
/compact <text>               preview with instructions
```

The preview lists each kept message (system / pinned / recent) and each
dropped message with its token estimate, plus the estimated size after
compaction. Applying writes the summary marker into the running history and
appends a `compaction` entry to the session with the compacted snapshot.
`src/context/manual-compaction.ts` is shared by the readline REPL and the Ink
TUI so both behave identically.

## Persistence and resume

A compaction session entry stores `messages` (the compacted view the model
saw), `tokensBefore` and `tokensAfter`. On resume, `Session.messages()`
uses the newest of the SQLite snapshot and the JSONL compaction snapshot,
then replays messages appended after it. Legacy compaction markers that
stored `last-N-messages` or a bare index are ignored as thresholds instead
of hiding the whole transcript. The conversation projection applies the
same rule, so the TUI shows the compacted transcript immediately.

## Status line

Every surface shows the measured context, not just cumulative usage:

- readline REPL: a muted status line after each turn;
- Ink TUI: the context meter in the status bar (`ctx used/window`),
  refreshed after turns and after `/compact`;
- `renderStatusBar` accepts optional `contextTokens`/`contextWindow`.

## Tests

- `src/context/__tests__/token-budget.test.ts` — estimator injection,
  breakdown, file references, status rendering.
- `src/context/__tests__/compaction.test.ts` — exact threshold boundary,
  pinned retention, preview, instructions.
- `src/context/__tests__/manual-compaction.test.ts` — `/compact` preview,
  apply, persistence entry, failure path.
- `src/context/__tests__/session.test.ts` and `projection.test.ts` —
  resume from a compaction snapshot, legacy marker compatibility.
- `src/__tests__/agent-loop-overflow.test.ts` — one compact-and-retry,
  then the error is surfaced.
