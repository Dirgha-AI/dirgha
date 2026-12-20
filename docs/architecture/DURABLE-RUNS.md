# Durable automation runs

Long-horizon agent work needs a durable execution primitive: a queued run must
survive a worker crash, a restarted process or a lost network connection
without being executed twice at the same time or silently disappearing. The
control plane stores that primitive beside the existing automation scheduler:
`automation_runs` carries a fenced lease and retry state, and
`automation_run_events` is the append-only journal of every transition.

No agent execution runtime is wired in this slice. Runs still start as
`queued` rows created by the existing scheduler, manual `…/run` route or webhook
route; a future runner (E4) claims them through the API below.

## State machine

The existing status CHECK is kept unchanged:

```
queued ──claim──▶ running ──complete succeeded──▶ succeeded
  ▲                 │
  │                 ├──wait (named signal / approval)──▶ waiting
  │                 │                                     │
  │                 │                     signal/approve──┴──▶ queued (attempt unchanged)
  │                 │                     expiry───────────▶ queued (attempt unchanged)
  │                 │                     cancel───────────▶ cancelled
  │                 │
  │                 ├──complete failed (retryable, attempt < max_attempts)──▶ queued
  │                 ├──complete failed (non-retryable or at max_attempts)──▶ failed
  │                 │
  └──lease expires──┤  attempt < max_attempts: requeued, next_attempt_at = now
                    └──lease expires──┘  attempt >= max_attempts: failed (error = lease_expired)
```

`skipped` remains a valid stored status but no transition enters it.
Cancellation from `queued`, `running` or `waiting` enters the terminal
`cancelled` status. `attempt` starts at 0, increments on the first claim of a
work attempt and is retained across a reclaim and across durable waits;
resuming from `waiting` does not increment it. `max_attempts` defaults to 3. A
new queued row has `checkpoint_seq = 0`, `checkpoint = null`, `priority = 1`,
`required_capabilities_json = '[]'` and lease fields null.

## Lease fencing

- A claim mints a random 32-byte token (`base64url`). Only its SHA-256 is
  stored (`lease_token_hash`); the plaintext appears once in the claim
  response and is never in a run DTO, an event or a log line.
- Every heartbeat, checkpoint and completion must present that token. The
  store compares it in constant time against the stored hash and checks that
  the run is `running` and `lease_expires_at > now`. Any mismatch, expired
  lease or terminal state returns `409 lease_conflict` (a missing run in the
  workspace returns `404`).
- Reclaiming an expired lease clears the old owner/hash/expiry and requeues or
  fails the row in a transaction. A new claim overwrites the hash, so a stale
  worker's token can never heartbeat, checkpoint or complete the reclaimed
  run. Attempts are fenced by the token, not by wall-clock luck.
- Claim skips `running` rows whose lease is still live. It first reclaims any
  expired running rows in the same workspace inside its transaction, then
  selects the highest-priority eligible queued row (`priority DESC,
  created_at ASC, rowid ASC`) whose `next_attempt_at` is null or due and whose
  required capabilities match the runner. Claiming returns `200 { run: null }`
  when nothing is eligible.

## Priority, fairness, quotas and capability matching

Each automation and run carries a `priority` integer from `0` (low) to `3`
(critical), defaulting to `1` (normal), and a `requiredCapabilities` string
list (default `[]`). Manual runs may override both; scheduled and webhook runs
inherit the automation's defaults. A run with no required capabilities matches
any runner; otherwise every required capability must be declared by the runner.

Runners declare capabilities when they register (`POST .../runners/register`,
also configurable on the worker through `RunnerConfig.capabilities` or the CLI
`--capabilities` flag / `DIRGHA_RUNNER_CAPABILITIES`). A claim may pass
`capabilities` directly or a `runnerId`, in which case the registered runner's
stored capabilities are used. Mismatched runs are left queued for a matching
runner.

Per-workspace scheduler settings live in `workspace_scheduler_settings`:

- `weight` (integer `1..100`, default `1`) controls the workspace's share of
  cross-workspace claim slots. The cross-workspace claim compares eligible
  workspaces by highest effective priority, then lowest weighted virtual
  runtime (advanced by `1 / weight` per claimed slot), so long-run slot shares
  follow the weights.
- `maxConcurrentRuns` (integer `0..1000`, default `0` meaning unlimited) caps
  how many live `running` leases a workspace may hold. A workspace at its cap
  is skipped by both workspace and cross-workspace claims until a lease
  completes or expires and is reclaimed.

Starvation protection has two layers: weights are always at least `1`, so a
backlogged low-weight workspace still receives slots, and queued runs age one
priority level per minute of waiting (capped at `3`) while a per-workspace
streak counter promotes the oldest lower-priority queued run after a bounded
run of higher-priority claims. `priority` is used to order the queue, not to
evict running work. Queued low-priority runs can be cancelled explicitly
through `POST .../automation-runs/:rid/cancel` (status becomes `skipped`,
`error = "cancelled"`, event kind `cancelled`); running runs are never
force-preempted because an executor may already hold side effects.

## Checkpoints

- `seq` is an integer from 1 to 1,000,000 and must be strictly greater than the
  run's stored `checkpoint_seq`. A stale or duplicate seq is `409
  checkpoint_conflict`; an invalid seq is `400`.
- `state` must be JSON-serializable and at most 65,536 UTF-8 bytes of
  `JSON.stringify(state)`. Larger state is refused with `400
  checkpoint_too_large`. There is one latest checkpoint per run; the event
  journal keeps the prior checkpoint events.
- A checkpoint refreshes `heartbeat_at` and `updated_at` but does **not**
  extend the lease. A worker still has to heartbeat to keep ownership.

## Retries and backoff

On `complete` with `status: "failed"`:

- `error` is stored truncated to 500 characters; `errorClass` is stored in the
  event data truncated to 80 characters.
- If `retryable === true` and `attempt < max_attempts`, the run returns to
  `queued` with `next_attempt_at = now + backoffMs`, where
  `backoffMs = min(3600000, retryAfterMs ?? 30000 * 2^(attempt-1))`. The lease
  is cleared and `finished_at` stays null. The event kind is `retry`.
- Otherwise the run becomes `failed` with `finished_at = now`, the lease is
  cleared and the event kind is `failed`.
- `succeeded` sets `finished_at`, clears the lease and error, and appends a
  `succeeded` event. A second completion is a lease conflict (`409`).

Default backoffs are 30 s after attempt 1, 60 s after attempt 2, 120 s after
attempt 3 and so on, capped at one hour. An explicit `retryAfterMs` overrides
the exponential delay and is still capped at one hour.

## Durable waits and signals

A run can park in `waiting` on a named signal or on an approval instead of
failing and burning an attempt. Two forward-only tables store the state:

- `automation_run_waits` — one row per wait: `signal`, `kind` (`signal` or
  `approval`), optional `approval_id`, `status` (`waiting`, `resumed`,
  `expired`, `cancelled`, `refused`), `resolution`, `payload_json`,
  `result_json`, `expires_at`, `created_at`, `resolved_at`. A partial unique
  index allows at most one `waiting` row per run.
- `automation_run_signals` — idempotent delivery log keyed by
  `(workspace_id, idempotency_key)`, recording the wait, signal name, payload,
  outcome (`resumed`, `terminated`, `expired`) and timestamp.

Entering a wait requires an active lease, appends a `waiting` event, clears
the lease and sets `status = 'waiting'`; `attempt` is unchanged. Resuming via a
signal or approval wake sets a `resume_without_attempt` flag on the run, which
the next claim consumes without incrementing `attempt`. The claimed run carries
`waitResult` (`{ waitId, signal, kind, approvalId, status, payload }`) so the
executor can continue from the work checkpoint (the waiting checkpoint merges
the prior checkpoint state instead of discarding it).

Signal delivery is idempotent: replaying the same `idempotencyKey` for the
same run and signal returns the prior result with `duplicate: true` and changes
nothing; reusing the key for a different run or signal is `409
signal_conflict`. Unknown signals are `404 wait_not_found`; a signal arriving
after the wait deadline records `wait_expired`, wakes the run with an expired
result and returns `409 wait_expired`; a signal for an already closed wait is
`409 wait_resolved`.

Approval waits are bounded by the approval's own `expires_at` (the earlier of
the requested deadline and the approval window). A recorded approval decision
wakes bound runs: `approve` resumes the run with `{ decision: "approve" }`
without consuming an attempt, `refuse` terminates the run as `failed`
(`error = "approval_refused"`), and approval expiry wakes the run with an
expired decision so the executor can fail closed. Pending approvals are expired
and their waits woken by the approvals service, the ACP/MCP gates and the
automation sweep.

Cancellation (`POST …/cancel`) closes any active wait as `cancelled`, clears
the lease and marks the run terminal `cancelled`; a second cancel is
idempotent and cancelling a terminal run is `409 run_conflict`. Waiting runs
have no lease, so the reaper never expires them; their waits are woken by
`expireApprovalsAndWakeWaits` or `sweepExpiredWaits` (both run from the
scheduler sweep and can be called directly with a fake clock in tests).

## Reaper and scheduler

`sweepExpiredAutomationRuns(repo, nowIso)` scans every workspace for
`running` rows whose `lease_expires_at <= nowIso`. For each row, in its own
transaction, it appends `lease_expired` `{ owner, attempt }` and then either:

- requeues the row (`queued`, `next_attempt_at = nowIso`, lease cleared) and
  appends `retry` `{ attempt, nextAttemptAt, errorClass: "lease_expired" }`
  when `attempt < max_attempts`; or
- marks it `failed` (`finished_at = nowIso`, `error = "lease_expired"`, lease
  cleared) and appends `failed` `{ errorClass: "lease_expired" }` when the
  attempt budget is exhausted.

The opt-in scheduler (`DIRGHA_AUTOMATIONS_ENABLED=1`) calls the sweep before
`runDueAutomations` inside its existing try/catch, so a sweep failure is logged
and never kills the timer. The sweep is also exported for tests and callers.

## Max-runtime deadlines

Every claim stamps `max_runtime_ms` (default 900,000 ms = 15 minutes; request
override `maxRuntimeMs` must be an integer from 1,000 to 86,400,000) and
`deadline_at = claim time + max_runtime_ms`. The run DTO exposes
`maxRuntimeMs`, `deadlineAt` and `scheduledFor`. Heartbeats extend the lease but
never move `deadline_at`; the deadline is absolute for that attempt.

- Runner enforcement: `DurableRunner` starts a timer for the remaining budget
  (derived from `deadlineAt - heartbeatAt`, so local clock skew does not shift
  it), aborts the executor signal at expiry (which kills a runaway
  `CommandExecutor` child), writes a `phase: "deadline_exceeded"` checkpoint
  and completes `status: "failed"`, `errorClass: "max_runtime_exceeded"`,
  `retryable: true`. Normal retry policy then requeues while
  `attempt < max_attempts` (outcome `retried`) or fails terminally (outcome
  `failed`).
- Server enforcement: `sweepDeadlineExceededRuns(repo, nowIso)` (also called by
  `runAutomationTick` and inline by claim) reclaims any `running` row whose
  `deadline_at <= nowIso`, even if its lease is still live. It appends
  `deadline_exceeded` `{ owner, attempt, deadlineAt }`, then either requeues
  with a `retry` event `{ errorClass: "max_runtime_exceeded" }` or marks the run
  `failed` with `error = "max_runtime_exceeded"` and a `failed` event
  `{ errorClass: "max_runtime_exceeded" }`. Reclaiming clears `deadline_at` so
  the next claim computes a fresh deadline.

## Cron catch-up and clock skew

Each automation carries `catchUpPolicy`, defaulting to `once` (valid values:
`once`, `skip`). `runDueAutomations` re-reads the due row in its transaction
and records the missed occurrence in `automation_runs.scheduled_for` (unique
per automation). A unique partial index plus the in-transaction re-check makes
duplicate ticks and two slightly skewed schedulers idempotent.

- `once`: any overdue occurrence queues exactly one run for the missed
  `next_run_at`, then advances `next_run_at` to the next occurrence strictly
  after `now`. It never queues one run per missed occurrence (no stampede).
- `skip`: if more than one occurrence is overdue beyond the
  `CATCH_UP_GRACE_MS` (60 s) skew window, the missed batch is dropped and only
  `next_run_at` advances; a single due occurrence inside the grace window still
  runs once.
- Clock skew: an early tick waits; a backward jump cannot re-fire an already
  advanced occurrence; a small forward skew on a second tick sees the advanced
  `next_run_at` and is a no-op. `scheduled_for` provides an extra database-level
  guard against replaying the same occurrence.

## Durable timers

`automation_timers` stores one-shot timers in SQLite: `id`, `workspace_id`,
`automation_id`, `fire_at`, `status` (`pending` / `fired` / `cancelled`),
`fired_at`, `payload_json` (≤64 KiB JSON), optional workspace-scoped
`idempotency_key`, `created_by` and timestamps. Pending timers survive process
and runner restarts; firing a timer queues one `schedule`-triggered automation
run and appends a `timer_fired` event `{ timerId, fireAt, payload }` to that
run's journal.

- Set: a repeated set with the same workspace `idempotencyKey` returns the
  existing row (`created: false`, HTTP 200) instead of inserting a duplicate.
- Cancel: cancelling a pending timer marks it `cancelled` (idempotent);
  cancelling a `fired` timer is `409 timer_conflict`.
- Fire: `fireDueTimers(repo, nowIso, workspaceId?)` fires pending timers with
  `fire_at <= nowIso` in one transaction each and flips `status` to `fired`
  with `fired_at = nowIso`. Firing the same timer twice (duplicate tick,
  restart or manual fire) produces one run. `fireAutomationTimer` force-fires
  one pending timer immediately; a cancelled timer is `409 timer_conflict` and
  an already-fired timer is returned unchanged.
- The scheduler tick runs deadline sweep → lease sweep → due timers → due
  schedules through `runAutomationTick(ctx, now)`, which is deterministic for a
  supplied fake clock.

## Event journal

`automation_run_events` is append-only by convention and primary key/unique
`(run_id, seq)`. Every transition appends an event with
`seq = COALESCE(MAX(seq), 0) + 1` inside the same transaction as the state
update. Event kinds are `claimed`, `heartbeat`, `checkpoint`, `succeeded`,
`failed`, `retry`, `lease_expired`, `deadline_exceeded` and `timer_fired`.
Existing runs created before this slice have no backfilled events.
`failed`, `retry`, `lease_expired`, `waiting`, `signaled`, `wait_expired`,
`wait_cancelled` and `cancelled`. Existing runs created before this slice have
no backfilled events.

The event wire shape is `{ id, runId, seq, kind, data, createdAt }` with `data`
parsed from `data_json`. `lease_token_hash` is never included.

## API

All routes are workspace-scoped under `/api/v1/workspaces/:wid`, require
identity, require `approver` for mutations (`viewer` for reading events), and
require CSRF for cookie sessions. Validation failures are `400`, unknown or
other-workspace runs are `404`, and lease conflicts are `409`.

```http
POST /api/v1/workspaces/:wid/automation-runs/claim
{ "owner": "runner-1", "leaseMs": 60000,
  "capabilities": ["gpu"], "runnerId": "rtr_..." }
→ 200 { "run": { ... }, "leaseToken": "<shown once>" }
→ 200 { "run": null }

POST /api/v1/automation-runs/claim
{ "owner": "scheduler-1", "leaseMs": 60000 }
→ 200 { "run": { ... }, "leaseToken": "<shown once>" }
→ 200 { "run": null }
```

The workspace claim is scoped to `:wid`. The global claim is authenticated and
schedules across the workspaces where the caller holds `approver` or higher (a
workspace-bound token sees only its own workspace), applying priority,
weighted fairness and concurrency caps.

```http
GET /api/v1/workspaces/:wid/scheduler
→ 200 { "settings": { "workspaceId", "weight", "maxConcurrentRuns", "updatedAt" } }

PUT /api/v1/workspaces/:wid/scheduler
{ "weight": 3, "maxConcurrentRuns": 2 }
→ 200 { "settings": { ... } }

POST /api/v1/workspaces/:wid/automation-runs/:rid/cancel
→ 200 { "run": { "status": "skipped", "error": "cancelled", ... } }
```

```http
POST /api/v1/workspaces/:wid/automation-runs/:rid/heartbeat
{ "leaseToken": "...", "extendMs": 60000 }
→ 200 { "run": { ... } }

POST /api/v1/workspaces/:wid/automation-runs/:rid/checkpoint
{ "leaseToken": "...", "seq": 2, "state": { "step": "fetch" } }
→ 200 { "run": { ... } }

POST /api/v1/workspaces/:wid/automation-runs/:rid/complete
{ "leaseToken": "...", "status": "failed", "error": "timeout",
  "errorClass": "transient", "retryable": true, "retryAfterMs": 15000 }
→ 200 { "run": { ... } }

GET /api/v1/workspaces/:wid/automation-runs/:rid/events
→ 200 { "run": { ... }, "events": [ { "id", "runId", "seq", "kind", "data", "createdAt" } ] }

POST /api/v1/workspaces/:wid/automation-runs/:rid/wait
{ "leaseToken": "...", "signal": "human-go", "expiresInMs": 60000 }
{ "leaseToken": "...", "approvalId": "apr_...", "expiresInMs": 60000 }
→ 201 { "run": { "status": "waiting", ... }, "wait": { "id", "signal", "kind", "status", "expiresAt", ... } }

POST /api/v1/workspaces/:wid/automation-runs/:rid/signal
{ "signal": "human-go", "idempotencyKey": "sig-1", "payload": { "answer": 42 } }
→ 200 { "delivered": true, "duplicate": false, "outcome": "resumed", "run", "wait", "signal" }
→ 200 { "delivered": false, "duplicate": true, "outcome": "resumed", "run", "wait", "signal" }

POST /api/v1/workspaces/:wid/automation-runs/:rid/cancel
{ "reason": "operator cancelled" }
→ 200 { "run": { "status": "cancelled", ... }, "wait": { ... } | null }

GET /api/v1/workspaces/:wid/automation-runs/:rid/waits
→ 200 { "run": { ... }, "waits": [ ... ], "signals": [ ... ] }
```

`leaseMs` (claim) and `extendMs` (heartbeat) are integers from 1000 to
3,600,000, defaulting to 60,000. `complete.status` is `succeeded` or `failed`.
Claim also accepts optional `maxRuntimeMs` (1000..86,400,000; default 900,000).
Run DTOs carry `attempt`, `maxAttempts`, `leaseOwner` (null unless running),
`leaseExpiresAt`, `heartbeatAt`, `nextAttemptAt`, `checkpointSeq`,
`checkpoint`, `maxRuntimeMs`, `deadlineAt`, `scheduledFor` and `updatedAt`,
<!-- evidence: src/runner/__tests__/durable-runner.test.ts -->
alongside the existing fields. Automations expose `catchUpPolicy` (`once` by
default; `skip` supported) and accept it on create and patch.

Durable timer routes (`viewer` for list, `approver` + CSRF for mutations):

```http
GET  /api/v1/workspaces/:wid/automation-timers[?automationId=...]
→ 200 { "timers": [ { "id", "automationId", "fireAt", "status", "firedAt",
                     "payload", "idempotencyKey", "createdBy", "createdAt", "updatedAt" } ] }

POST /api/v1/workspaces/:wid/automation-timers
{ "automationId": "auto_...", "fireAt": "2026-12-19T12:00:00.000Z",
  "payload": { ... }, "idempotencyKey": "optional-key" }
→ 201 { "timer": { ... }, "created": true }
→ 200 { "timer": { ... }, "created": false }   // same idempotencyKey

POST /api/v1/workspaces/:wid/automation-timers/:tid/cancel
→ 200 { "timer": { ... } }                     // 409 timer_conflict if fired

POST /api/v1/workspaces/:wid/automation-timers/:tid/fire
→ 200 { "timer": { ... } }                     // force-fire pending now

POST /api/v1/workspaces/:wid/automation-timers/fire
→ 200 { "fired": 1, "timers": [ ... ] }        // fire all due timers in workspace
```
`checkpoint`, `priority`, `requiredCapabilities`, `updatedAt`,
`resumeWithoutAttempt` and `waitResult`, alongside the existing fields. `expiresInMs` on wait is an integer from 1,000 to
604,800,000 (default 3,600,000).

## Outbox and idempotency keys

Side effects and idempotent run/step creation build on this lease/journal
contract in [`OUTBOX-IDEMPOTENCY.md`](OUTBOX-IDEMPOTENCY.md): a durable outbox
with fenced drain leases, workspace-scoped hashed idempotency keys with TTL
cleanup, and the `Idempotency-Key` routes for manual/webhook runs, run steps
and side-effect enqueue.

## Relation to the runner and fleet work

The remote runner claims automation runs through this contract, heartbeats
while working, checkpoints progress and completes with a retryable or terminal
failure. An `approval_required` executor result parks the run with
`POST …/wait` (using the executor's `approvalId` or `signal`) and returns a
`waiting` outcome instead of a failed completion; on resume the runner passes
the `resume` result and the preserved checkpoint to the executor. Durable
waits and signals live on the same journal and lease rules; the database schema
stays forward-only.

The typed workflow/step contract and versioned checkpoint envelope live in
`src/workflow/` (see `WORKFLOW-CHECKPOINTS.md`); a runner can persist that
envelope in `checkpoint` without changing the durable-run store or wire shape.

## Non-goals in this slice

- No workflow DSL, graph execution, scheduling language or conditional steps
  in this control-plane slice (the separate `src/workflow/` contract covers
  typed steps, dependencies and memoization only).
- No agent execution runtime is wired here; runs are not actually executed.
- No new run statuses or changes to the existing status CHECK.
- No event backfill for runs created before this migration.
- No cross-workspace claiming, no lease stealing before expiry and no
  multi-writer coordination beyond SQLite's single-writer transaction.
- Timers are one-shot automation wake-ups; recurring work stays on automation
  schedules. No per-timer timezone or cron expression.
- No lease stealing before expiry, no forced preemption of running work, and
  no multi-writer coordination beyond SQLite's single-writer transaction.
- No Postgres backend or multi-region scheduler; the cross-workspace claim is
  still bounded by the single SQLite writer.
