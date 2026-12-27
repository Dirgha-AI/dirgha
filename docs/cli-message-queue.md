# CLI message queue, steer, session tree and next-step cards

<!-- evidence: src/state/__tests__/session-tree.test.ts src/tui/__tests__/prompt-queue.test.ts src/tui/__tests__/recommendations.test.ts -->

Four related CLI/TUI capabilities: keep typing while the agent works, steer
the running turn, see nested sessions as a tree, and get deterministic
next-step suggestions when a turn ends.

## Message queue

While a turn is streaming, submissions are not interleaved into the running
request and not dropped. They land in the prompt queue shown above the input
box:

```
queued (2, 1 steer) — runs after current turn · ↑ edit last · Ctrl+T steer
  1. run the focused tests
  2. [steer] prefer a smaller diff
```

Items run in submission order when the turn finishes. Before delivery the
queue can be reordered, edited or cleared:

| Action | Key / command |
|---|---|
| Pull the last message back into the input | `↑` on an empty input while busy |
| Reorder the last message | `Alt+↑` / `Alt+↓` |
| Mark the draft as steer | `Ctrl+T` (toggle, shown as `[steer]`) |
| List the queue | `/queue` |
| Clear the queue | `/queue clear` |
| Edit message `n` (or replace with text) | `/queue edit <n> [text]` |
| Remove message `n` | `/queue rm <n>` |
| Move message `n` earlier / later | `/queue up <n>` / `/queue down <n>` |
| Switch message `n` to steer / back | `/queue steer <n>` / `/queue queue <n>` |

`/queue ...` lines typed while busy are control commands; every other line is
queued as a prompt. Positions are 1-based in the UI.

The queue model lives in `src/tui/prompt-queue.ts` as pure functions over an
immutable array, so every transition is unit-tested without rendering Ink.

## Steer

A steer is a queued message marked for mid-turn delivery. Instead of waiting
for the turn to finish, it is injected at the next **step boundary** — the
start of the next ReAct iteration (after the current model/tool step). The
agent receives it as a marked user message (`[steer] ...`) in its live
history and can adjust direction without the turn being aborted or restarted.

`src/tui/steer.ts` implements this through a `SteerTransport` seam:

- `createHistorySteerTransport(history)` appends the marked user message to
  the running history.
- `createRecordingSteerTransport()` records deliveries for tests.
- `SteerRelay` makes delivery idempotent per message id.
- `createSteerBoundaryHook({ readQueue, writeQueue, createTransport })`
  returns the `beforeTurn` hook: it injects pending steers and writes back the
  queue minus what was delivered.

If the turn ends before another boundary, remaining steers are drained as
ordinary prompts by the post-turn run, so nothing is stranded.

## Nested sessions

Subagent and branch sessions are children of the session that spawned
them. The tree model also accepts a `compaction` kind for compaction
children (context compaction currently records an entry in the parent
session instead of creating a child, so no such link is written today).
The state index records the link:

```json
{
  "sessionId": "…-sub-1a2b3c4d",
  "startedAt": "2026-12-20T03:00:00.000Z",
  "parentSessionId": "…",
  "kind": "subagent"
}
```

`kind` is `subagent`, `branch` or `compaction` (absent/`root` = top level).
`registerChildSession(childId, parentId, kind, model?)` registers and links in
one call; `linkSession` refuses unknown parents, self-links and cycles. The
subagent delegator also appends a `parent_session` system entry to the child
JSONL, so the link survives a rebuilt index.

`src/state/session-tree.ts` turns the flat list into a tree and renders it
with box-drawing connectors (roots newest-first, siblings chronological):

```
9f3a2c1d  2026-12-20 03:00  active  My session
├─ a12b3c4d  2026-12-20 03:01  done [subagent]  explore parser
│  └─ e5f6a7b8  2026-12-20 03:02  done [branch]  summary branch
└─ c9d0e1f2  2026-12-20 03:03  done [branch]  experiments
```

The same renderer backs `/sessions` (Ink TUI) and `dirgha state`. Orphans are
shown as roots and cyclic links are ignored, so corrupt state can never hang
the list.

## Recommendation cards

When a turn ends, the TUI derives next-step suggestions from that turn's
transcript and shows them as cards:

```
Next steps — Tab to cycle · Enter to use · Esc to dismiss
▸ 1. Run the tests — files changed without a test run
  2. Review the diff — uncommitted edits in this turn
```

`Tab`/`Shift+Tab` cycles, `Enter` on an empty input puts the selected prompt in
the input box for editing before sending, and `Esc` dismisses the cards.

Suggestions are computed by pure functions in
`src/tui/recommendations.ts`, never by a live model:

1. `deriveTurnFacts(messages)` reduces the turn to tool calls (with error
   flags), written/edited files, whether a test command ran or failed, whether
   a commit was made, and the assistant text.
2. `recommendNextSteps(facts)` applies ordered rules and returns at most three
   cards: fix failing tests, inspect a failed tool call, run tests after edits,
   review the diff, commit passing changes, summarize a commit, or continue.

The same facts always produce the same cards (stable ids, prompts and
reasons), which the tests assert.

## Tests

```bash
npx vitest run src/tui/__tests__/prompt-queue.test.ts \
  src/tui/__tests__/steer.test.ts \
  src/tui/__tests__/recommendations.test.ts \
  src/state/__tests__/session-tree.test.ts
npx tsc --noEmit -p tsconfig.json
```
