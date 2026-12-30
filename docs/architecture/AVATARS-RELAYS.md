# Avatar relays and swarm mode

<!-- evidence: packages/control-plane/test/avatars.test.ts -->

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
`packages/control-plane` and `bench/relay-swarm`. P1 slices implemented on top
of P0 are: runner-up promotion (`POST /avatar-relays/:id/promote`), the
approval-gated raise budget (`POST /avatar-relays/:id/raise-budget` plus the
`avatar.relay` `raise_budget` applier wired into the approvals decision route),
and AV2 multi-slot swarms: `mode: "swarm"` with `slotCount` lanes,
`avatar_relay_slots` lane rows, tiered targets/directions, lane-scoped clean
runner workspaces, deterministic fan-in selection, shared budget/stop handling
across lanes, approval-gated start (`POST /avatar-relays` with
`requireStartApproval: true`) and apply (`POST /avatar-relays/:id/apply`), lane
and event inspection routes, and swarm-aware cancellation/promotion. The rest
of P1 (optional stateless reviewer, deterministic plateau gate, usage
settlement and Avatar budget pre-check, web/desktop swarm board, CLI
swarm/promote/apply, swarm benchmark arm) and P2 (hardening, receipts, Captain
integration) are roadmap designs, not implemented behavior.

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
finished loops stay readable as their archive state. The schema also reserves
`awaiting_approval` and `paused`; `awaiting_approval → active` requires an
approved start (or an approved budget raise when parked). A swarm parked on
budget resumes its lanes only after an approved raise-budget.

Leg status (`avatar_relay_legs.status`) starts `queued` and ends `promoted`
(strictly better), `rejected` (`not_improved`), `failed` (`evaluator_error`) or
`cancelled`. The CHECK also reserves `claimed`, `running` and `scored`; P0 keeps
in-flight state on the linked `automation_runs` row.

Lane status (`avatar_relay_slots.status`) starts `pending`, moves to `active`
when its leg is enqueued, and ends `completed`, `failed` or `cancelled`.

**Legs and retries differ.** A crashed or timed-out leg retries the same
`automation_runs` row under existing lease/backoff rules (`attempt` increases,
`leg_number` does not) in a new clean workspace from the same base artifact.
Only the loop enqueues a new leg, as a new run row and a new `leg_number`.

## Data tables

P0 adds one forward-only migration; every row is workspace-scoped.

| Table / column | Purpose |
|---|---|
| `avatar_relays` | Loop definition and state: `id`, `workspace_id`, optional `avatar_id`, `name`, `goal_prompt`, `direction` (`minimize`/`maximize`), `evaluator_cmd`, `evaluator_args_json`, `artifact_path` (default `artifact.txt`), `target_score`, `best_score`, `best_artifact`, `best_sha256`, `best_leg_id`, `best_slot_index`, `budget_cents`, `spent_cents`, `leg_budget_cents`, `max_legs` (default 6), `legs_used`, `status`, `mode` (`single`/`swarm`), `slot_count`, `max_concurrent_legs`, `created_by`, timestamps, `started_at`, `applied_at` |
| `avatar_relay_legs` | One row per leg: `id`, `relay_id`, `leg_number` (unique per relay), `slot_index` (0 in single mode), `tier` (`tight`/`medium`/`bold` in swarm mode), `run_id` (the leased run), `status`, `base_score`, `base_artifact`, `base_sha256`, `target_score`, `result_score`, `result_artifact`, `result_sha256`, `verdict`, `error`, timestamps |
| `avatar_relay_slots` | One row per swarm lane: `id`, `relay_id`, `workspace_id`, `slot_index` (unique per relay), `tier`, `direction`, `target_score`, `status`, `legs_used`, per-lane `best_score`/`best_artifact`/`best_sha256`, `last_leg_id`, timestamps |
| `avatar_relay_events` | Append-only loop journal: `id`, `relay_id`, `seq` (unique per relay), `kind`, `data_json`, `created_at` |
| `automations.kind` | Default `routine`; each relay owns one hidden `kind='relay'` automation so `automation_runs.automation_id` and the runner's Avatar lookup work unchanged. Automation lists and counts exclude `kind='relay'` |
| `automation_runs.relay_leg_id` | Nullable link to the relay leg, indexed on `(workspace_id, relay_leg_id)`; run DTOs expose `relayLegId` |

The definition is not editable while active. P0 stores artifacts inline on the
relay and leg rows (redacted, 256 KiB UTF-8 cap). AV2 adds `avatar_relay_slots`
and the lane columns; content-addressed `avatar_relay_artifacts` and a frozen
`definition_json`/`definition_hash` with instructions version and hash remain
roadmap.

## API

Routes are under `/api/v1/workspaces/:wid`. Reads need `viewer`; mutations need
`approver` and CSRF for cookie sessions (bearer runner tokens work for runner
calls). Cross-workspace ids return `404`; stale leases or scored legs `409`.

| Method | Path | Notes |
|---|---|---|
| `POST` | `/avatar-relays` | Body: `name`, `goalPrompt`, `direction` (default `minimize`), `evaluatorCmd`, `evaluatorArgs?`, `artifactPath?`, `seedArtifact`, `targetScore?`, `budgetCents?`, `legBudgetCents?`, `maxLegs?`, `avatarId?`, plus swarm fields: `mode?` (`single`/`swarm`, inferred from `slotCount > 1`), `slotCount?` (2–8, default 3 for swarm; aliases `slots`/`lanes`), `maxConcurrentLegs?` (1..slotCount, default slotCount), `tierTargets?` (`{ tight, medium, bold }`), `slots?` (per-lane `{ tier?, direction?, targetScore? }`), `requireStartApproval?`. Evaluates the seed host-side (400 on failure), stores it as best, creates the hidden automation and enqueues the first leg(s). With `requireStartApproval` the relay starts `awaiting_approval` with no legs and opens a pending `avatar.relay` `start` approval. Returns `201 { relay, leg, slots, lanes, approvalId?, approval? }` |
| `GET` | `/avatar-relays` | `{ relays, count }` |
| `GET` | `/avatar-relays/:id` | `{ relay, legs, events, slots, lanes }` |
| `GET` | `/avatar-relays/:id/lanes` | `{ lanes, slots, count }` (`/slots` is an alias) |
| `GET` | `/avatar-relays/:id/lanes/:slotIndex` | `{ lane, legs, count }` for one lane; unknown lane is `404` |
| `GET` | `/avatar-relays/:id/events` | `{ events, count }` in `seq` order |
| `POST` | `/avatar-relays/:id/cancel` | Loop → `cancelled`, queued legs cancelled, their queued runs marked `skipped`, active/pending lanes cancelled; returns `{ relay, cancelledLegIds }`. Idempotent |
| `POST` | `/avatar-relays/:id/promote` | Body: `legId` (required), `reason?` (≤500 chars). The leg must belong to this relay and carry a numeric `resultScore` and stored `resultArtifact` — a scored runner-up; queued/unscored/failed legs are `409`, an unknown or foreign leg is `400`, a cancelled relay is `409`. Sets best score/artifact/sha and best-leg pointers, updates the lane's best in swarm mode, changes nothing else (status stays truthful, no auto-refill, no enqueue) and appends `relay_leg_promoted` `{ legId, legNumber, score, previousBestScore, reason }` (plus `slotIndex`/`tier` in swarm mode). Returns `{ relay, promotedLegId }` |
| `POST` | `/avatar-relays/:id/raise-budget` | Body: `additionalCents` (positive integer; rejected when it would exceed the `RELAY_BUDGET_MAX_CENTS` cap; a non-parked relay is `409`). Opens a pending approval (tool `avatar.relay`, action `raise_budget`, rule `avatar.relay.raise_budget`) and returns `202 { status: "pending_approval", approvalId, approval }`; the relay is untouched until an approve decision. Approval applies exactly once fail-closed: `budget_cents += additionalCents`, `parked → active`, event `budget_raised` `{ approvalId, additionalCents, budgetCents }`; refuse/expiry/replay never apply. A swarm refills lanes that have no active leg; a single-slot loop is not auto-enqueued |
| `POST` | `/avatar-relays/:id/apply` | Body: `computerId?`, `rootPath?` (one required), `outputPath?` (safe relative path, default `artifactPath`). Opens a pending approval (tool `avatar.relay`, action `apply`, rule `avatar.relay.apply`) and returns `202 { status: "pending_approval", approvalId, approval }`. On approve, writes the current best artifact once inside the computer root or approved root path, sets `applied_at` and appends `best_applied` `{ approvalId, computerId, path, artifactSha256, score, actor }`; refuse/replay/wrong state fail closed |
| `GET` | `/automation-runs/:rid/relay-leg` | `{ leg: null }` for non-relay runs; otherwise the leg brief context. Never exposes the evaluator command or arguments |
| `POST` | `/automation-runs/:rid/relay-artifact` | Body `{ leaseToken, content }`. Checks the live lease and unscored leg, redacts and size-checks the candidate, evaluates host-side, records the outcome and enqueues the next leg(s) when allowed. Returns `{ artifact: { sha256, bytes }, score, ok, verdict, accepted, bestScore, relayStatus, nextLegId, nextLegIds, fanIn }` |

Leg context: `runId`, `relayId`, `legId`, `legNumber`, `slotIndex`, `tier`,
`mode`, `slotCount`, `goalPrompt`, `direction`, `targetScore`, `baseScore`,
`baseArtifact` (`filename`, `content`, `sha256`) or `null`, `avatarId`,
`artifactPath`, plus a bound Avatar's current `instructions`, `model` and
`roleModels` map (P0 reads them when the brief is served; P1 freezes
instructions version and hash at creation). `HttpExecutor` resolves the leg's
`writer` role model before falling back to the leg/Avatar model; response token
usage is reported to the per-step cost ledger with honest unknown pricing. The
host evaluator is a subprocess and does not invoke a model, so `reviewer` is
stored for reviewer-role call sites but not yet run as a model-based relay
review pass.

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
Swarm legs additionally see only their own lane slot number and tier in the
envelope; they never see other lanes, the lane table or fan-in state.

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
- After the claim the runner fetches the leg context, makes a fresh
  lane-scoped directory under the relay workspace root
  (`--relay-workspace-root` / `DIRGHA_RUNNER_RELAY_ROOT`, default OS temp),
  writes only the base artifact, checkpoints `{ phase: "relay_leg", relayId,
  legId, legNumber, slotIndex, tier, mode, targetScore, baseArtifactSha256 }`
  (references only) and runs the executor there. Every leg, including each
  parallel swarm lane, gets its own fresh directory; lanes never share a
  workspace.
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
  When the runner sandbox policy is `auto` or `strict`, relay legs also run
  through the bwrap adapter (leg directory writable only, network denied by
  default, fail closed if unavailable); `off` keeps the direct-spawn developer
  profile.

## Budgets and stop conditions

- **P0 spend rule:** `budget_cents` (0 means uncapped) and `leg_budget_cents`.
  On enqueue, if the budget is non-zero and `spent_cents + leg_budget_cents >
  budget_cents`, the loop becomes `parked` with no run; else `leg_budget_cents`
  is added to `spent_cents` and `legs_used` rises.
- **After scoring:** target reached or crossed (direction-aware) → `target_hit`;
  else `legs_used >= max_legs` → `completed`; else the next leg would exceed
  the budget → `parked`; else enqueue the next leg from the current best.
- **Swarm lanes (AV2):** `slotCount` lanes share the loop budget, leg cap and
  best artifact; `maxConcurrentLegs` caps how many lanes may hold an active leg
  (at most one leg per lane, default `slotCount`). Initial dispatch fills lanes
  in slot order. A lane's first leg starts from the seed/global best; after a
  leg is scored its lane refills from the current global best when capacity,
  budget and `maxLegs` allow. Tiers `tight`, `medium`, `bold` are assigned
  round-robin; with a loop target `tight` is the target and `medium`/`bold`
  stretch a quarter and a half of the seed-to-target gap past it
  (direction-aware), or explicit `tierTargets`/`slots` override them. Target
  hit cancels other queued lanes and completes the loop; when the leg cap is
  reached with no active lane the loop completes. Deterministic fan-in selects
  the winner by score, then lower slot index, then smaller artifact hash, then
  leg id, and appends `relay_swarm_fanin`; arrival order never changes the
  winner. If the next lane leg would exceed the budget the loop parks, keeps
  already-queued lanes scoreable, and resumes only on an approved raise-budget.
- **Cancel** sets `cancelled`, cancels queued legs and marks their queued runs
  `skipped`, and cancels active/pending lanes. Loops are archived by status,
  never deleted.
- **Remaining P1 caps:** usage settlement, Avatar budget pre-check,
  `max_wall_ms`, per-slot caps, stall/patience limits and workspace caps on
  loops, slots and concurrency.

## Events and audit

`avatar_relay_events` is append-only with `seq = max(seq) + 1` in the same
transaction as the state change. P0 kinds: `relay_created`, `relay_leg_enqueued`,
`relay_leg_scored`, `relay_best_promoted`, `relay_leg_rejected`,
`relay_leg_failed`, `relay_budget_parked`, `relay_loop_completed`,
`relay_cancelled`. Per-leg lifecycle events (`claimed`, `checkpoint`,
`succeeded`, `failed`, `retry`, `lease_expired`) stay in `automation_run_events`.
Events carry ids, hashes and numeric scores only: no artifact content, lease
token, evaluator command, arguments or raw output, and no API keys. The
implemented P1 slices add `relay_leg_promoted`, `budget_raised`, and for swarm
lanes: `relay_slot_assigned`, `relay_start_requested`, `relay_started`,
`relay_swarm_fanin` (reason, winner ids/score/hash and candidate ids/scores),
and `best_applied` (approval id, computer id, relative path, hash, score,
actor). Start/cancel/apply events record the acting user or approval id.

Remaining P1 adds `relay_review`, `relay_target_assigned`, signed
`relay.completed` / `relay.best_applied` traces and offline-verifiable receipts.

## Approval gates and swarm extension (P1)

Approval gates reuse the approvals inbox as the `avatar.relay` tool, applied
fail-closed after approval; refusal, expiry or a second decision never applies:
**start** (`POST /avatar-relays` with `requireStartApproval: true` opens rule
`avatar.relay.start`; approval moves `awaiting_approval → active` and dispatches
the first lane legs), **raise_budget** (when parked; rule
`avatar.relay.raise_budget`; applies the new limit once, records
`budget_raised`, and refills a swarm's idle lanes without auto-refilling a
single-slot loop) and **apply** (`POST /avatar-relays/:id/apply`, rule
`avatar.relay.apply`; writes the best artifact into a configured `local` or
`worktree` computer root, or an approved `rootPath` with a safe relative
`outputPath`, records `best_applied` and `applied_at`; always separate from
finding the best artifact). Approval inputs are canonical-JCS hashed, the
signed action/target must match the input, and replays are detected from the
journaled approval id.

Swarm mode (`mode: "swarm"`, `slotCount = K`) runs K independent lanes sharing
only the loop's best artifact and score plus each lane's own best: lanes get
tiered targets/directions (`tight`, `medium`, `bold`) round-robin and each
lane's first leg starts from the seed before following the global best, so
slower-starting higher-ceiling approaches survive. Lanes claim legs as runners
free up (`maxConcurrentLegs`), with no barrier and no lane chat, and each leg
runs in its own lane-scoped clean workspace; a probe-leg and optional static
hint are roadmap items. `POST /avatar-relays/:id/promote` switches the global
base to a runner-up with a recorded reason. The deterministic plateau gate
(consecutive non-improving legs resetting the target to a recomputed bold value
without losing the best artifact) and an optional stateless reviewer that sees
scores and ids only remain roadmap.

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
| P1 | Swarm slots, tiered targets, early diversity and lineage, runner-up promotion, deterministic plateau gate plus optional stateless reviewer, `avatar.relay` approvals (start, raise budget, apply), usage settlement and Avatar budget pre-check, web/desktop relay board, CLI swarm/promote/apply, benchmark harness | Implemented slices: runner-up promotion, approval-gated raise budget (`avatar.relay` / `raise_budget`), and AV2 multi-slot swarms (`avatar_relay_slots`, tiered targets/directions, lane-scoped clean workspaces, deterministic fan-in, shared budget/stop handling, approval-gated start and apply, lane/event routes, swarm-aware cancel/promote). Remaining: plateau gate/reviewer, usage settlement and Avatar budget pre-check, web/desktop swarm board, CLI swarm/promote/apply, swarm benchmark arm |
| P2 | Mid-leg progress and promotion, external artifact store for large or multi-file bundles, team/Captain relay tools, receipts and replay, cost analytics, adaptive policies | Roadmap; not implemented |

## Related

- [AVATARS.md](AVATARS.md) — Avatars, teams, computers, automations and runner.
- [DURABLE-RUNS.md](DURABLE-RUNS.md) — lease fencing, checkpoints, retries, run journal.
