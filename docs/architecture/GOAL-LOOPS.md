# Goal Loops, Loop Detection, Caps, and Stall Escalation

<!-- evidence: src/kernel/__tests__/goal-loop.test.ts -->
<!-- evidence: src/subagents/__tests__/loop-guard.test.ts -->

The kernel runs long-horizon work through `runAgentLoop` (`src/kernel/agent-loop.ts`)
and the goal-oriented wrapper `runGoalLoop` (`src/kernel/goal-loop.ts`).
Together they provide bounded execution: a loop that repeats itself, stops
making progress, or reaches a resource cap ends cleanly with a persisted
checkpoint and a human escalation artifact instead of hanging silently.

## 1. Loop and no-progress detection

Every assistant message and every tool `(call, result)` pair is observed by
`StableLoopGuard` (`src/subagents/loop-guard.ts`). The guard recognises six
patterns:

| Pattern | Default threshold | Trigger |
| --- | --- | --- |
| `repeated_tool_call` | 8 calls | Same tool name and canonically identical args |
| `repeated_refusal` | 6 calls | Same tool/args returning `isError: true` |
| `repeated_error` | 6 calls | Identical error text, even across different tools/args |
| `repeated_content` | 6 calls | Same tool/args returning the same error content prefix |
| `output_stagnation` | 3 turns | Assistant output prefix unchanged across turns |
| `no_progress_turns` | 6 turns | Consecutive turns with no successful tool call |

The identical-failure thresholds sit above a normal test-fix-retest loop
(edit, re-run the same failing command, see a different error, edit again):
a model that is making progress is not aborted after two runs of the same
command. A true loop still trips — the same failing call or identical error
text repeated 6–8 times, or six consecutive turns with no successful tool
call.

Thresholds are configurable per run through `AgentLoopConfig.loopGuard`
(`maxRepeatedToolCalls`, `maxIdenticalRefusals`, `maxIdenticalErrors`,
`maxIdenticalContentRepeats`, `maxTurnsWithoutProgress`, `maxNoProgressTurns`,
`contentPrefixLen`). Non-positive or non-finite overrides are ignored.

For the CLI, the same values come from `--max-identical-refusals`,
`--max-identical-errors`, `--max-repeated-tool-calls`,
`--max-identical-content-repeats`, `--max-turns-without-progress`,
`--max-no-progress-turns`; the `DIRGHA_LOOP_GUARD_*` environment variables;
or a `loopGuard` block in the user config (`~/.dirgha/config.json`) or the
project config (`<workspace>/.dirgha/config.json`). Flags win over env, env
wins over config.

When a pattern trips, the loop:

1. Emits `loop_detected` with `pattern`, `reason`, `turnCount`, `stepCount`,
   and `toolCallCount`.
2. Emits a non-retryable `error` with `reason: "loop"` for existing consumers.
3. Appends the pending tool results to history first, so the transcript ends
   with a valid assistant `tool_use` / user `tool_result` pair and can be
   resumed.
4. Persists a checkpoint and emits an escalation artifact (see §3).
5. Stops with `stopReason: "loop"` and `stopDetail.loopPattern`.

The legacy injectable `loopDetector` (used by sub-agents) still works and is
routed through the same stop/checkpoint/escalation path.

## 2. Resource caps

`AgentLoopConfig.budget` enforces hard caps for a run:

| Cap | Field | Counter |
| --- | --- | --- |
| Total tokens | `maxTokens` | `inputTokens + outputTokens` |
| Input tokens | `maxInputTokens` | `inputTokens` |
| Output tokens | `maxOutputTokens` | `outputTokens` |
| Cost (USD) | `maxCostUsd` | `costUsd` from `costCalculator` |
| Model steps | `maxSteps` | turns started |
| Tool calls | `maxToolCalls` | tool calls processed |
| Wall clock | `maxWallClockMs` | `clock() - loopStartedAt` |

`AgentLoopConfig.clock` injects a millisecond clock (default `Date.now`) so
time caps are deterministic in tests. Caps are checked before a turn, after
the model response, and after tool execution. Reaching a cap stops with
`stopReason: "budget"` and `stopDetail.cap`.

If a token/cost/time/step cap trips while tool calls are pending, the loop
does not execute those calls; it records synthetic `[BUDGET]` error tool
results so the transcript remains structurally valid for resume. A
`maxToolCalls` cap executes up to the remaining allowance and records
`[BUDGET]` results for the overflow calls.

## 3. Checkpoints, escalation, and resumability

On a loop or cap stop the loop persists and emits:

- **Checkpoint** (`LoopCheckpoint`, schema `dirgha.goal-checkpoint/1`):
  `checkpointId`, `reason` (`loop` or `budget`), `trigger`, `detail`, and a
  `progress` snapshot (`turnCount`, `stepCount`, `toolCallCount`,
  `messageCount`, `usage`). Persisted to the session as a `system` entry with
  `event: "goal_checkpoint"` plus `session.writeSnapshot(history)`, and
  emitted as `checkpoint_saved`.
- **Escalation artifact** (`EscalationArtifact`, schema
  `dirgha.goal-escalation/1`): `kind` (`loop`, `stall`, or `cap`), `trigger`,
  `reason`, human-readable `message`, `resumable: true`, `checkpointId`,
  progress, and a `resumeHint`. Persisted as a session `system` entry with
  `event: "escalation"`, emitted as an `escalation` event, and passed to the
  optional `onEscalation` sink.
- **Result fields**: `AgentResult` carries `checkpoint`, `escalation`,
  `stopDetail`, `stepCount`, and `toolCallCount` in addition to the transcript
  `messages`. Callers resume by passing the saved transcript back to
  `runAgentLoop` (or `runGoalLoop` with `resumeState` / `initialMessages`).

Stall patterns (`output_stagnation`, `no_progress_turns`) produce
`kind: "stall"`; other detector patterns produce `kind: "loop"`; budget caps
produce `kind: "cap"`. No stop path ends silently.

## 4. Goal loop wrapper

`runGoalLoop` (`src/kernel/goal-loop.ts`) drives one objective across
continuations:

- Tracks `GoalLoopState` (`active`, `paused`, `blocked`, `budget_limited`,
  `complete`) with cumulative usage, turns, tool calls, continuation counts,
  and stall streaks. State is persisted as session `system` entries with
  `event: "goal_state"` and optionally observed via `onGoalState`.
- Applies `budget` across the whole goal by passing only the remaining
  allowance to each continuation.
- Runs an optional `check` after each continuation. A passing check marks the
  goal `complete`. A failing check appends a continuation prompt and keeps
  working; consecutive continuations with no tool calls increment
  `stalledContinuations`.
- After `stallLimit` (default 3) stalled continuations the goal is marked
  `blocked`, a goal checkpoint is saved, and a stall escalation artifact is
  emitted. Without an explicit `check`, a clean `end_turn` completes the goal.
- A kernel `loop` stop maps to `blocked`; a `budget` stop maps to
  `budget_limited`. Both preserve the kernel escalation/checkpoint and can be
  resumed with `resumeState` and the prior `messages`.

## 5. Verification

Targeted deterministic tests live in
`src/kernel/__tests__/goal-loop.test.ts` and cover repeated-tool,
repeated-error, no-progress, output-stagnation, token/time/step/tool-call
caps, fake-clock timeouts, checkpoint persistence, escalation events, goal
completion, budget-limited mapping, resume, and continuation stalls.
