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

`skipped` is entered when a queued run is cancelled (status `skipped`,
`error = "cancelled"`, event `cancelled`). `attempt` starts at 0, increments on
every claim and is retained across a reclaim; `max_attempts` defaults to 3. A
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

## Event journal

`automation_run_events` is append-only by convention and primary key/unique
`(run_id, seq)`. Every transition appends an event with
`seq = COALESCE(MAX(seq), 0) + 1` inside the same transaction as the state
update. Event kinds are `claimed`, `heartbeat`, `checkpoint`, `succeeded`,
`failed`, `retry`, `lease_expired` and `cancelled`. Existing runs created
before this slice have no backfilled events.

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
```

`leaseMs` (claim) and `extendMs` (heartbeat) are integers from 1000 to
3,600,000, defaulting to 60,000. `complete.status` is `succeeded` or `failed`.
Run DTOs carry `attempt`, `maxAttempts`, `leaseOwner` (null unless running),
`leaseExpiresAt`, `heartbeatAt`, `nextAttemptAt`, `checkpointSeq`,
`checkpoint`, `priority`, `requiredCapabilities` and `updatedAt`, alongside the
existing fields.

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
- No lease stealing before expiry, no forced preemption of running work, and
  no multi-writer coordination beyond SQLite's single-writer transaction.
- No Postgres backend or multi-region scheduler; the cross-workspace claim is
  still bounded by the single SQLite writer.
