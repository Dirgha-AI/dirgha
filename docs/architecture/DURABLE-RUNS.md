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
  │                 ├──complete failed (retryable, attempt < max_attempts)──▶ queued
  │                 ├──complete failed (non-retryable or at max_attempts)──▶ failed
  │                 │
  └──lease expires──┤  attempt < max_attempts: requeued, next_attempt_at = now
                    └──lease expires──┘  attempt >= max_attempts: failed (error = lease_expired)
```

`skipped` remains a valid stored status but no transition in this slice enters
it. `attempt` starts at 0, increments on every claim and is retained across a
reclaim; `max_attempts` defaults to 3. A new queued row has
`checkpoint_seq = 0`, `checkpoint = null` and lease fields null.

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
  selects the oldest eligible queued row (`created_at ASC, rowid ASC`) with
  `next_attempt_at` null or due. Claiming returns `200 { run: null }` when
  nothing is eligible.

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

The event wire shape is `{ id, runId, seq, kind, data, createdAt }` with `data`
parsed from `data_json`. `lease_token_hash` is never included.

## API

All routes are workspace-scoped under `/api/v1/workspaces/:wid`, require
identity, require `approver` for mutations (`viewer` for reading events), and
require CSRF for cookie sessions. Validation failures are `400`, unknown or
other-workspace runs are `404`, and lease conflicts are `409`.

```http
POST /api/v1/workspaces/:wid/automation-runs/claim
{ "owner": "runner-1", "leaseMs": 60000 }
→ 200 { "run": { ... }, "leaseToken": "<shown once>" }
→ 200 { "run": null }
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
```

`leaseMs` (claim) and `extendMs` (heartbeat) are integers from 1000 to
3,600,000, defaulting to 60,000. `complete.status` is `succeeded` or `failed`.
Claim also accepts optional `maxRuntimeMs` (1000..86,400,000; default 900,000).
Run DTOs carry `attempt`, `maxAttempts`, `leaseOwner` (null unless running),
`leaseExpiresAt`, `heartbeatAt`, `nextAttemptAt`, `checkpointSeq`,
`checkpoint`, `maxRuntimeMs`, `deadlineAt`, `scheduledFor` and `updatedAt`,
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

## Relation to the runner and fleet work

E4's remote runner is expected to claim automation runs through this contract,
heartbeat while working, checkpoint progress and complete with a retryable or
terminal failure. E12's fleet durability work adds durable waits and a web
dashboard on top of the same journal and lease rules; the database schema
stays forward-only.

## Non-goals in this slice

- No workflow DSL, graph execution, scheduling language or conditional steps.
- No agent execution runtime is wired here; runs are not actually executed.
- No new run statuses or changes to the existing status CHECK.
- No event backfill for runs created before this migration.
- No cross-workspace claiming, no lease stealing before expiry and no
  multi-writer coordination beyond SQLite's single-writer transaction.
- Timers are one-shot automation wake-ups; recurring work stays on automation
  schedules. No per-timer timezone or cron expression.
