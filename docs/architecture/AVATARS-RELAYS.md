# Avatar relays and swarm mode

A **relay** is an improvement loop for one objective with a numeric score. Each
**leg** is a bounded attempt by a fresh Agent invocation: it starts in a clean
workspace from the current best artifact only, works against one goal and one
target score, and returns a candidate artifact. A host-side evaluator scores the
candidate, the loop keeps the best artifact, and the next leg starts fresh. A
**swarm** (roadmap, P1) runs several independent relay slots against tiered
targets and shares only the best artifact and score.

**Status:** this page is the reference contract for relay mode. P0 (single-slot
relay on the durable runner) is implemented: the schema, `/avatar-relays`
routes, host evaluator, clean-workspace leg brief, runner `relay-leg` and
`relay-artifact` endpoints, and the deterministic benchmark harness live under
`packages/control-plane` and `bench/relay-swarm`. One P1 slice is implemented
on top of P0: runner-up promotion (`POST /avatar-relays/:id/promote`) and the
approval-gated raise budget (`POST /avatar-relays/:id/raise-budget` plus the
`avatar.relay` `raise_budget` applier wired into the approvals decision route).
The rest of P1 (swarm slots, tiered targets, reviewer, start/apply gates,
surfaces) and P2 (hardening, receipts, Captain integration) are roadmap
designs, not implemented behavior.

## Motivation

Long-lived solo runs accumulate instructions drift, memory write-back and a
working directory of prior notes, scripts and tooling, which pushes the agent to
keep polishing its first approach. Relay mode changes four things:

- **Fresh-context legs.** Each leg is a new executor invocation with no
  conversation, Avatar memory, team chat, prior leg output or tooling.
- **Best-artifact-only handoff.** Only the current best artifact's full content
  is carried forward, plus its score and one target.
- **Host-side scoring.** The leg sees one direction and one target number, never
  the evaluator command, paths or score history.
- **Bounded loops.** Hard leg and spend limits park or complete the loop cleanly.

Teams, group chat and the Captain remain for decomposable work; relay has no
agent-to-agent chat, only the shared best artifact and score.

## State model

Relay status (`avatar_relays.status`) starts `active` and ends in one of:

```
target hit → target_hit    max legs → completed    budget → parked
unrecoverable error → failed                      cancel → cancelled
```

Those states are terminal in P0: a parked loop never resumes automatically, and
finished loops stay readable as their archive state. P1 adds `draft`,
`awaiting_approval`, `paused` and `parked_budget`; `awaiting_approval → active`
needs an approved start or budget raise.

Leg status (`avatar_relay_legs.status`) starts `queued` and ends `promoted`
(strictly better), `rejected` (`not_improved`), `failed` (`evaluator_error`) or
`cancelled`. The CHECK also reserves `claimed`, `running` and `scored`; P0 keeps
in-flight state on the linked `automation_runs` row.

**Legs and retries differ.** A crashed or timed-out leg retries the same
`automation_runs` row under existing lease/backoff rules (`attempt` increases,
`leg_number` does not) in a new clean workspace from the same base artifact.
Only the loop enqueues a new leg, as a new run row and a new `leg_number`.

## Data tables

P0 adds one forward-only migration; every row is workspace-scoped.

| Table / column | Purpose |
|---|---|
| `avatar_relays` | Loop definition and state: `id`, `workspace_id`, optional `avatar_id`, `name`, `goal_prompt`, `direction` (`minimize`/`maximize`), `evaluator_cmd`, `evaluator_args_json`, `artifact_path` (default `artifact.txt`), `target_score`, `best_score`, `best_artifact`, `best_sha256`, `budget_cents`, `spent_cents`, `leg_budget_cents`, `max_legs` (default 6), `legs_used`, `status`, `created_by`, timestamps |
| `avatar_relay_legs` | One row per leg: `id`, `relay_id`, `leg_number` (unique per relay), `slot_index` (0 in P0), `run_id` (the leased run), `status`, `base_score`, `base_artifact`, `base_sha256`, `target_score`, `result_score`, `result_artifact`, `result_sha256`, `verdict`, `error`, timestamps |
| `avatar_relay_events` | Append-only loop journal: `id`, `relay_id`, `seq` (unique per relay), `kind`, `data_json`, `created_at` |
| `automations.kind` | Default `routine`; each relay owns one hidden `kind='relay'` automation so `automation_runs.automation_id` and the runner's Avatar lookup work unchanged. Automation lists and counts exclude `kind='relay'` |
| `automation_runs.relay_leg_id` | Nullable link to the relay leg, indexed on `(workspace_id, relay_leg_id)`; run DTOs expose `relayLegId` |

The definition is not editable while active. P0 stores artifacts inline on the
relay and leg rows (redacted, 256 KiB UTF-8 cap). P1 adds `avatar_relay_slots`,
content-addressed `avatar_relay_artifacts` and a frozen
`definition_json`/`definition_hash` with instructions version and hash.

## API

Routes are under `/api/v1/workspaces/:wid`. Reads need `viewer`; mutations need
`approver` and CSRF for cookie sessions (bearer runner tokens work for runner
calls). Cross-workspace ids return `404`; stale leases or scored legs `409`.

| Method | Path | Notes |
|---|---|---|
| `POST` | `/avatar-relays` | Body: `name`, `goalPrompt`, `direction` (default `minimize`), `evaluatorCmd`, `evaluatorArgs?`, `artifactPath?`, `seedArtifact`, `targetScore?`, `budgetCents?`, `legBudgetCents?`, `maxLegs?`, `avatarId?`. Evaluates the seed host-side (400 on failure), stores it as best, creates the hidden automation and enqueues leg 1. Returns `201 { relay, leg }` |
| `GET` | `/avatar-relays` | `{ relays, count }` |
| `GET` | `/avatar-relays/:id` | `{ relay, legs, events }` |
| `POST` | `/avatar-relays/:id/cancel` | Loop → `cancelled`, queued legs cancelled, their queued runs marked `skipped`; returns `{ relay, cancelledLegIds }` |
| `POST` | `/avatar-relays/:id/promote` | P1 slice. Body: `legId` (required), `reason?` (≤500 chars). The leg must belong to this relay and carry a numeric `resultScore` and stored `resultArtifact` — a scored runner-up; queued/unscored/failed legs are `409`, an unknown or foreign leg is `400`, a cancelled relay is `409`. Sets best score/artifact/sha, updates `updated_at`, changes nothing else (status stays truthful, no auto-refill, no enqueue) and appends `relay_leg_promoted` `{ legId, legNumber, score, previousBestScore, reason }`. Returns `{ relay, promotedLegId }` |
| `POST` | `/avatar-relays/:id/raise-budget` | P1 slice. Body: `additionalCents` (positive integer; rejected when it would exceed the `RELAY_BUDGET_MAX_CENTS` cap; a non-parked relay is `409`). Opens a pending approval (tool `avatar.relay`, action `raise_budget`, rule `avatar.relay.raise_budget`) and returns `202 { status: "pending_approval", approvalId, approval }`; the relay is untouched until an approve decision. Approval applies exactly once fail-closed: `budget_cents += additionalCents`, `parked → active`, event `budget_raised` `{ approvalId, additionalCents, budgetCents }`; refuse/expiry/replay never apply. No leg is auto-enqueued by this slice |
| `GET` | `/automation-runs/:rid/relay-leg` | `{ leg: null }` for non-relay runs; otherwise the leg brief context. Never exposes the evaluator command or arguments |
| `POST` | `/automation-runs/:rid/relay-artifact` | Body `{ leaseToken, content }`. Checks the live lease and unscored leg, redacts and size-checks the candidate, evaluates host-side, records the outcome and enqueues the next leg when allowed. Returns `{ artifact: { sha256, bytes }, score, ok, verdict, accepted, bestScore, relayStatus, nextLegId }` |

Leg context: `runId`, `relayId`, `legId`, `legNumber`, `slotIndex`,
`goalPrompt`, `direction`, `targetScore`, `baseScore`, `baseArtifact`
(`filename`, `content`, `sha256`) or `null`, `avatarId`, `artifactPath`, plus a
bound Avatar's current `instructions`, `model` and `roleModels` map (P0 reads
them when the brief is served; P1 freezes instructions version and hash at
creation). `HttpExecutor` resolves the leg's `writer` role model before falling
back to the leg/Avatar model; response token usage is reported to the per-step
cost ledger with honest unknown pricing. The host evaluator is a subprocess and
does not invoke a model, so `reviewer` is stored for reviewer-role call sites
but not yet run as a model-based relay review pass.

## Leg brief contract

A fresh leg sees only: a static envelope (objective, direction as `lower is
better` / `higher is better`, current best score, one target score, artifact
path, unseen-evaluator rule, return the complete artifact only); the frozen goal
prompt; the best artifact content and hash (or "none yet"); for a bound Avatar
its instructions and model; and an output contract. It never sees memory rows,
team chat, prior leg output, reviewer notes, target history, tuning scripts,
other slots, or the evaluator command, arguments, directory or output; the brief
builder reads none of those.

`CommandExecutor` gets the brief on stdin; its clean workspace holds only the
base artifact at `artifactPath`, to be replaced in place. `HttpExecutor` gets
the envelope plus Avatar instructions as system message, and the goal, delimited
best artifact and a fenced `<<<ARTIFACT>>> … <<<END_ARTIFACT>>>` contract as
user message (a fenced block wins; otherwise the whole response is used).

## Host-side evaluator

- Configured by an approver at loop creation, never sent to a leg or written
  into an event. Spawned as argv without a shell (`shell: false`) in a fresh
  temp directory with the candidate at `artifactPath`, a minimal environment
  (system path and temp variables) and the directory removed in `finally`.
- P0 limits: 30 s timeout with process kill, 64 KiB stdout cap; the last
  non-empty stdout line must parse as JSON `{ "ok": boolean, "score": number }`.
- `ok: false`, non-zero exit, timeout or unparsable output records
  `evaluator_error` (`verdict: 'evaluator_error'`), stores no score and never
  promotes. Promotion is strict and direction-aware: `minimize` when `score <
  best_score`, `maximize` when `score > best_score`; else `rejected`.
- P1 adds seed trees, a 120 s default / 10 min max timeout, `target_hit` and
  `ceiling_hint` fields, a correctness-tests-first gate and a frozen digest.

## Runner behavior

- Each leg is an ordinary queued `automation_runs` row claimed under the
  existing fenced lease (`DURABLE-RUNS.md`); claiming, heartbeating, retrying
  and reclamation are unchanged and no new run statuses are added.
- After the claim the runner fetches the leg context, makes a fresh directory
  under the relay workspace root (`--relay-workspace-root` /
  `DIRGHA_RUNNER_RELAY_ROOT`, default OS temp), writes only the base artifact,
  checkpoints `{ phase: "relay_leg", relayId, legId, legNumber, targetScore,
  baseArtifactSha256 }` (references only) and runs the executor there.
- On success it submits the candidate (`result.artifact` or executor output) via
  `POST …/relay-artifact` with the lease token **before** completing `succeeded`.
  A lease conflict is `lease_conflict`; a failed submission completes the run as
  a non-retryable failure.
- Relay runs skip the generic memory write-back (`writeMemory`); the bound
  Avatar still moves working/idle and runner heartbeats continue.
- The per-leg directory (HOME, TMP, caches) is removed in `finally`; a crashed
  worker may leave an orphan, and a retry always gets a new clean directory.
  Executor error, timeout and lease expiry use existing backoff on the same run.
- `CommandExecutor` uses the leg directory as cwd and a clean environment for
  relay legs; `HttpExecutor` uses the relay envelope and fenced extraction.

## Budgets and stop conditions

- **P0 spend rule:** `budget_cents` (0 means uncapped) and `leg_budget_cents`.
  On enqueue, if the budget is non-zero and `spent_cents + leg_budget_cents >
  budget_cents`, the loop becomes `parked` with no run; else `leg_budget_cents`
  is added to `spent_cents` and `legs_used` rises.
- **After scoring:** target reached or crossed (direction-aware) → `target_hit`;
  else `legs_used >= max_legs` → `completed`; else the next leg would exceed
  the budget → `parked`; else enqueue the next leg from the current best.
- **Cancel** sets `cancelled`, cancels queued legs and marks their queued runs
  `skipped`. Loops are archived by status, never deleted.
- **P1 caps:** reserve-before-dispatch and usage settlement, Avatar budget
  pre-check, `max_wall_ms`, `max_concurrent_legs`, `slot_count`, per-slot caps,
  stall/patience limits and workspace caps on loops, slots and concurrency.

## Events and audit

`avatar_relay_events` is append-only with `seq = max(seq) + 1` in the same
transaction as the state change. P0 kinds: `relay_created`, `relay_leg_enqueued`,
`relay_leg_scored`, `relay_best_promoted`, `relay_leg_rejected`,
`relay_leg_failed`, `relay_budget_parked`, `relay_loop_completed`,
`relay_cancelled`. Per-leg lifecycle events (`claimed`, `checkpoint`,
`succeeded`, `failed`, `retry`, `lease_expired`) stay in `automation_run_events`.
Events carry ids, hashes and numeric scores only: no artifact content, lease
token, evaluator command, arguments or raw output, and no API keys. The
implemented P1 slice adds `relay_leg_promoted` and `budget_raised`.

P1 adds `relay_review`, `relay_target_assigned`, `relay_best_applied`,
`relay_budget_raised`, signed `relay.completed` / `relay.best_applied` traces
and offline-verifiable receipts.

## Approval gates and swarm extension (P1)

Approval gates reuse the approvals inbox as a new `avatar.relay` tool, applied
fail-closed after approval; refusal, expiry or a second decision never applies:
**start** (loops needing approval or above the workspace threshold; approval
moves `awaiting_approval → active`), **raise_budget** (when parked; applies the
new limit once and records `budget_raised`, never auto-refilling) and **apply**
(writes the best artifact to a configured computer, worktree or patch output
and records `best_applied`; always separate from finding the best artifact).

Swarm mode (`mode: "swarm"`, `slot_count = K`) runs K independent slots sharing
only the loop's best artifact and score plus each slot's own best: slots get
tiered targets (`tight`, `medium`, `bold`) round-robin and each slot's first leg
starts from the seed or a static hint before following the global best, so
slower-starting higher-ceiling approaches survive; a probe leg validates the
evaluator before other slots open; slots claim legs as runners free up
(`max_concurrent_legs`), with no barrier and no slot chat;
`POST /avatar-relays/:id/promote` switches the global base to a runner-up with a
recorded reason. The plateau gate stays deterministic (consecutive
non-improving legs reset the target to a recomputed bold value without losing
the best artifact); an optional stateless reviewer sees scores and ids only and
can only confirm a reset the deterministic gate allows.

## Security boundaries

- **No shell.** The evaluator spawns with `shell: false` and explicit argv; no
  leg-supplied value reaches a command line, and evaluator configuration is
  never sent to a leg.
- **Temporary workspace.** Each leg runs in a fresh directory holding only the
  base artifact; the evaluator uses its own throwaway directory.
- **Environment isolation.** Relay command legs keep only essential system
  variables, with HOME, USERPROFILE, TMPDIR and TMP inside the leg directory;
  parent `OPENCODE_*`, `DIRGHA_*`, `*_TOKEN` and `*_API_KEY` values are stripped;
  no git remotes or credentials are seeded.
- **Limits and audit.** Candidates are redacted and capped at 256 KiB; paths are
  relative, safe and at most 8 segments; evaluator output is capped and timed
  out; lease tokens are verified against their hash and never logged; events
  hold hashes and scores only.
- **No self-grading.** Only an approver-configured host evaluator scores
  candidates; legs cannot submit scores, and applying needs its own approval.

## Benchmark plan and limits

Arms share the runner, lease and budget machinery, model, instructions, seed
artifact, evaluator, budget and wall-clock caps: **solo** (one long-running
executor session), **fleet K** (K independent solo runs), **relay K=1**,
**swarm K=2/4** (P1) and a carryover ablation (relay passing prior notes and
workspace forward). The primary metric is **cost-to-target** (spend until the
best score first meets the pre-registered target, censored at budget); secondary
metrics are time-to-target, best score at budget, success rate with paired
comparison, leg productivity, reset quality and reliability counts (evaluator
errors, lease conflicts, orphan workspaces, secret leaks).

Targets, budgets, sample size and analysis scripts are pre-registered before
real runs; evidence keeps raw leg and event journals plus fingerprints. The P0
benchmark test uses deterministic scripted agents to self-test the harness only,
not to measure model quality.

Limits: relay fits objectives with a cheap deterministic evaluator and a scalar
target; it discards expensive setup and loses to teams or solo runs on
decomposable work. P0 benchmark samples are small and directional only; swarm
scaling claims wait for our own benchmark to pass its pre-registered gate, and
until then swarm stays opt-in and labeled experimental.

## P0 versus roadmap

| Phase | Scope | State |
|---|---|---|
| P0 | Single-slot relay loop, relay/leg/event tables, host evaluator, runner relay path with clean workspace and lean brief, create/list/get/cancel, leg brief and artifact endpoints, CLI create/list/show/legs/events/stop | Contract specified here; implementation lands separately and is not on this branch |
| P1 | Swarm slots, tiered targets, early diversity and lineage, runner-up promotion, deterministic plateau gate plus optional stateless reviewer, `avatar.relay` approvals (start, raise budget, apply), usage settlement and Avatar budget pre-check, web/desktop relay board, CLI swarm/promote/apply, benchmark harness | Slice implemented: runner-up promotion and the approval-gated raise budget (`avatar.relay` / `raise_budget`); the rest is roadmap |
| P2 | Mid-leg progress and promotion, external artifact store for large or multi-file bundles, team/Captain relay tools, receipts and replay, cost analytics, adaptive policies | Roadmap; not implemented |

## Related

- [AVATARS.md](AVATARS.md) — Avatars, teams, computers, automations and runner.
- [DURABLE-RUNS.md](DURABLE-RUNS.md) — lease fencing, checkpoints, retries, run journal.
