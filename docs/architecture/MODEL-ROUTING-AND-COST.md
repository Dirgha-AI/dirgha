# Mid-task model switching, role models and per-step cost ledger

<!-- evidence: src/intelligence/__tests__/av3-model-routing.test.ts src/gateway/__tests__/model-routing.test.ts -->

Status: implemented slice (AV3). This page documents the contracts, the call
sites that honour per-role models, and the honest limits.

## 1. Mid-task model switching

Switching models between turns changes only the model/provider used by the next
call. The transcript and context are preserved.

- **CLI interactive (readline and Ink TUI):** `/model <provider/model>` switches
  the active model. Any provider/model-shaped id is accepted even when it is not
  in the local price catalogue; bare unknown names stay rejected so typos do not
  silently change models. `/models` browses the catalogue and can also pick an
  arbitrary id.
- **Persistence:** every switch writes a `model_change` entry
  (`{ type: "model_change", from, to }`) to the session JSONL. `dirgha resume`
  without `--model` continues with the latest persisted model, and
  `dirgha stats` uses `model_change` to attribute later usage.
- **Desktop:** the composer ModelPicker persists the thread's
  `connectionId`/`model` through `thread/execution/update` (and `thread/model`
  remains accepted); thread history is untouched. The picker shows the thread
  model, falling back to `agents.defaults` when the thread has no override.
- **Honest limit:** switching is between turns, not mid-stream. An in-flight
  turn finishes on the model it started with.

## 2. Role-model pairs (planner / writer / reviewer)

A single base model remains the fallback for every role. Role entries are
optional, non-empty model ids; an absent, empty or whitespace role entry falls
back to the base model.

### CLI config

```json
{
  "model": "deepseek/deepseek-v4.1-flash-1214",
  "roleModels": {
    "planner": "deepseek/deepseek-v4.1-flash-1214",
    "writer": "anthropic/claude-sonnet-4-6",
    "reviewer": "openai/gpt-5.5"
  }
}
```

Validation rejects unknown role keys and empty/overlong values; hand-edited
invalid entries are dropped with a warning and valid entries are kept.

### Avatar map (control plane)

`POST/PATCH /api/v1/workspaces/:wid/avatars` accept `roleModels` with the same
three keys. Avatars store `role_models_json` (default `{}`) and return
`roleModels` on reads. Unknown keys, empty ids or non-object values return 400.

### Call sites that honour roles

| Surface | Role | Behaviour |
|---|---|---|
| Agent loop (`src/kernel/agent-loop.ts`) | `writer` | Runs the loop with `roleModels.writer` when set; requires a provider factory to route a different model. Emits a `step_cost` event per successful call with the actual model/provider. |
| Context compaction / summaries (CLI one-shot, readline, Ink, resume) | `planner` | Uses `roleModels.planner` for the summariser model when set. |
| `/review [focus]` (CLI slash) | `reviewer` | Runs a reviewer pass over the session transcript with `roleModels.reviewer`, falling back to the session model. Writes one reviewer-role ledger row. |
| Control-plane `HttpExecutor` (durable runner, routine and relay legs) | `writer` | Uses `avatar.roleModels.writer` (or relay leg `roleModels.writer`) before falling back to the Avatar/relay model. |

### Honest limits

- The agent loop executes the `writer` role; `planner` is honoured by compaction
  summarisation, not by a separate plan-then-execute call site yet.
- The host-side relay evaluator is a deterministic subprocess and does **not**
  call a model. Relay leg generation honours the `writer` role; `reviewer` is
  stored and resolved for reviewer-role call sites, and is not yet invoked by a
  model-based relay reviewer (that remains a later P1 slice).
- Subagent delegation uses the single `defaultModel` today; it does not read
  `roleModels`.
- Desktop and web do not expose a role-model editor yet; they display the
  single Avatar/thread model honestly.

## 3. Per-step cost ledger

One record is written per model call.

### CLI ledger

Path: `~/.dirgha/cost-ledger.jsonl` (one JSON object per line).

Fields: `ts`, `sessionId`, `threadId`, `avatarId`, `runId`, `step`, `role`,
`provider`, `model`, `inputTokens`, `outputTokens`, `cachedTokens`, `costUsd`,
`pricing`.

`costUsd` is `null` when the model is absent from the price catalogue, and
`pricing` is `"unknown"` — an unknown model is never reported as free.
Known-free catalogue entries report `costUsd: 0` with `pricing: "free"`;
entries flagged estimated report `pricing: "estimated"`.

Summary CLI:

```
dirgha cost steps
dirgha cost steps --session <sessionId> --run <runId> --avatar <avatarId>
dirgha cost steps --json
```

The summary sums stored rows and reports `steps`, token totals, `costUsd`
(priced rows only), `pricedSteps`, `unknownCostSteps`, and breakdowns by role,
provider and model. The session `/cost` command shows step count and unknown
pricing count alongside cumulative tokens/cost.

### Control-plane ledger

Table `avatar_cost_ledger` (`workspace_id`, `avatar_id`, `run_id`, `session_id`,
`role`, `model`, `provider`, tokens, `cost_usd`, `pricing`, `created_at`).

- `POST /api/v1/workspaces/:wid/automation-runs/:rid/step-cost` (approver +
  CSRF/bearer, `leaseToken` required in body) records one executor step.
  `usage.costUsd` may be `null` with `pricing: "unknown"`; the control plane has
  no price catalogue, so `HttpExecutor` reports token usage with null cost and
  `pricing: "unknown"` rather than guessing.
- `GET /api/v1/workspaces/:wid/cost-ledger?runId=&avatarId=&sessionId=` returns
  `{ summary, steps }`, reconciling totals from stored rows.
- The durable runner reports `ExecutorResult.usage` best-effort before completing
  a run; command executors report no usage and create no row.
