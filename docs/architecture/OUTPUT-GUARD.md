# Output-anomaly guard

A model turn can fail at the boundary without a transport error: it can emit
a literal tool-call frame as text, stop after announcing an edit it never
made, repeat lines or reasoning, or hit the output token cap mid-answer.
Without a guard, one bad turn becomes a permanent conversation defect or an
infinite retry. The output-anomaly guard classifies and recovers those turns
inside the agent loop, and records every recovery decision.

## Where it lives

- `src/kernel/output-guard.ts` — pure parser, sanitiser, classifier and
  recovery-decision helpers (`createOutputGuardHandler`,
  `parseLiteralToolCalls`, `stripLiteralToolCallFrameworks`,
  `sanitizeOutputText`, `sanitizeOutputMessage`, `mergeResumedAssistant`,
  `keepThinkingAssistant`, `stripThinkingForRequest`, `hasResumeHeadroom`).
- `src/kernel/agent-loop.ts` — invokes the guard after the provider response
  and before tool extraction and message append. Retries stay inside the
  current turn; the outer turn loop is unchanged.
- `src/kernel/message.ts` — `assembleTurn` captures the provider's
  `stop_reason` so length truncation is distinguishable from a normal stop.
- `src/providers/stop-reason.ts` and the OpenAI-compatible, Anthropic and
  Gemini adapters — map each wire finish reason to the canonical
  `stop_reason` event (`stop`, `length`, `tool_use`, `max_tokens`, `error`,
  `aborted`).
- `src/kernel/types.ts` — `AgentEvent` gains `stop_reason` and
  `output_anomaly`; `AgentResult.outputAnomalies` lists every recovery
  decision for the run.

## What it detects and does

- **Literal tool-call frames in text.** A complete frame is rebuilt
  deterministically into a real tool call, including frames naming unknown
  tools so the normal tool error teaches the model. An incomplete frame is
  never rebuilt; it is stripped and the turn is retried with guidance.
- **Text-only output that looks like a tool call** (unparsed tool-like
  output) — guided retry.
- **Premature action stops** — the model says it will edit or run something
  and stops without calling a tool; guided retry tells it to call the tool.
- **Repeated lines or repeated reasoning** — bounded guided or silent retry.
- **Length truncation** — a continuation request resumes the answer with the
  prior thinking kept (`keepThinking`), or retries with thinking off when the
  budget cannot fit a resume; near the context wall the loop hands off to
  compaction instead of resampling blindly.
- **Fallback** — when retries are exhausted, the turn is sanitised/stripped
  with an explicit placeholder rather than appended raw.

Retries are capped per turn. A rebuilt tool call still goes through the
normal permission, sandbox and receipt path: recovery never grants
permission and never erases a denial.

## Receipted decisions

Every recovery action emits:

1. an `output_anomaly` event on the agent event stream (session id, turn
   index, anomaly kind, action, attempt, and whether the action was
   observe-only);
2. a session `system` entry (`event: "output_anomaly"`) so the decision is
   in the durable transcript;
3. an audit entry via `appendAudit` (`kind: "output_anomaly"`).

The run result carries the same records in `outputAnomalies`.

## Controls

- Default on. `DIRGHA_DISABLE_OUTPUT_GUARD=1` disables the guard.
- `DIRGHA_OUTPUT_GUARD_OBSERVE=1` runs detection and emits the receipted
  decision without applying the recovery action (observe-only rollout).
- `runAgentLoop` accepts an `outputGuard` config override for callers and
  tests.

## Honest limits

- The guard is a boundary heuristic, not a security boundary. It cannot make
  a wrong answer correct; it prevents malformed output from poisoning the
  conversation and makes each recovery visible.
- History hardening, post-400 overflow recovery and the loop guard are
  unchanged and still run alongside the output guard.
