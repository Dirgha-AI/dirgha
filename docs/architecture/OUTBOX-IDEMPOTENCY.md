# Outbox and idempotency keys

Durable runs need side effects (webhooks, mail, external calls) that survive a
worker crash without running twice. The control plane adds two tables beside
the durable run journal:

- `durable_outbox` — an at-least-once delivery queue for side effects.
- `idempotency_keys` — a dedupe ledger that turns at-least-once delivery into
  exactly-once *effects* and returns prior results for duplicate API calls.

Migration is additive and forward-only in `src/db/schema.ts`. Raw caller keys
are never stored: both tables keep a workspace-scoped SHA-256 hash.

## Exactly-once effect semantics

Delivery is at-least-once by design; effects are deduplicated by key:

1. Enqueue a side effect (`enqueueOutbox` or the side-effect API) with a stable
   `Idempotency-Key`. A duplicate key returns the existing row and the first
   payload wins.
2. A drain worker claims the oldest due row under a fenced lease
   (`claimOutboxItem` / `drainOutbox`). Only one concurrent drain can claim a
   row; expired `processing` leases are reclaimed.
3. The handler runs inside `runIdempotentEffect` under scope
   `outbox:<kind>` and key `<row key hash>`. A pending key is reserved under a
   lease (one winner; a concurrent caller gets `409 idempotency_in_progress`).
4. On handler success the effect result is committed to `idempotency_keys`
   (status `completed`) **before** the outbox row is acknowledged.
5. `markOutboxDelivered` checks the lease token and stores the result on the
   outbox row.

If the worker dies after step 4 and before step 5, the outbox row stays
`processing` until its lease expires. A restarted drain reclaims it, calls
`runIdempotentEffect`, sees the completed key and returns the prior result
without invoking the handler again, then acknowledges the row. A crash before
step 4 leaves no completed key, so the effect is retried; handlers that talk to
an external system should forward the stable key from the delivery input to
that system as a second line of defence.

Handler failures are recorded on the row and retried with exponential backoff
`min(1h, 30s * 2^(attempt-1))` until `max_attempts` (default 5, max 50), after
which the row becomes `failed`.

## Idempotency keys on run, step and side-effect APIs

All three surfaces accept an optional or required `Idempotency-Key` header
(8–200 visible ASCII characters, no spaces). A duplicate key returns the prior
result with an `idempotent-replay: true` header; the first request wins even if
a later request carries a different body. A request hash is stored for audit
only.

| Surface | Scope | First response | Replay |
|---|---|---|---|
| `POST /api/v1/workspaces/:wid/automations/:aid/run` | `automation_run` | `202 { run }` | `200 { run }` (same run id) |
| `POST /api/v1/automations/:aid/hook` | `automation_hook_run` | `202 { run }` | `200 { run }` (same run id) |
| `POST /api/v1/workspaces/:wid/automation-runs/:rid/steps` | `run_step:<runId>` | `200 { result, replayed: false }` | `200 { result, replayed: true }` |
| `POST /api/v1/workspaces/:wid/automation-runs/:rid/side-effects` | workspace key space | `202 { outbox, replayed: false }` | `200 { outbox, replayed: true }` |

The step and side-effect routes require the run's active fenced lease
(`leaseToken`); a stale or missing lease is `409 lease_conflict`. A new step
appends one `step` event to `automation_run_events`; a replay does not append a
second event. A side-effect replay returns the existing outbox row, including
its `status` and `result` once delivered.

## TTL and cleanup policy

- Completed idempotency records live for `24h` by default (`ttlMs` may override
  per call up to `30d`). After `expires_at` the key may be reused.
- Pending records carry a `60s` lease; a crashed in-flight effect can be taken
  over after `lease_expires_at`. A pending record is only purged when both its
  lease and TTL have lapsed.
- `cleanupExpiredIdempotencyKeys(repo, nowIso)` deletes expired records and is
  safe to run on a schedule. It returns the number of rows removed.
- Delivered/failed outbox rows are retained for audit by default;
  `pruneOutbox(repo, olderThanIso)` removes them past an operator-chosen
  retention cutoff.

## Drain worker

`drainOutbox(repo, handler, { owner, nowIso, ... })` drains up to `maxItems`
rows synchronously per call (one pass). `startOutboxDrainer` wraps it in an
unref'd, non-overlapping interval loop for embedding processes. The `nowIso`
and clock inputs are injectable so tests can drive lease expiry and TTL with a
fake clock. `onAfterEffect` is a fault-injection seam for crash tests: throwing
there simulates a process death after the effect commit and before the outbox
ack.

## Postgres adapter readiness (not implemented)

The control plane's only backend today is SQLite (`node:sqlite`). The outbox
and idempotency schema/queries are adapter-ready for a future Postgres
backend (DI4), which does not exist yet:

- Portable DDL: composite primary key, `UNIQUE`, `CHECK`, `ON CONFLICT DO
  NOTHING`, plain indexes and ISO-8601 `TEXT` timestamps (no SQLite-only
  functions or `rowid` in the table design).
- Portable writes: single-row inserts/updates with equality predicates; the
  unique constraint is the final arbiter under concurrent writers.
- Adapter work when Postgres lands: translate `?` binds to `$n`, drop
  `rowid` from the claim ordering (use `created_at, id`), wrap the claim
  select in `FOR UPDATE SKIP LOCKED`, and use `TIMESTAMPTZ` columns if desired.
  The SQLite `BEGIN IMMEDIATE` transaction in `Repository.transaction` maps to
  a normal `BEGIN`/`COMMIT` block.

## Honesty limits

- No Postgres backend exists in this slice; parity is by portable schema and
  documented adapter steps, verified only against SQLite.
- No built-in side-effect handler is wired into the server: applications supply
  the handler to `drainOutbox`/`startOutboxDrainer`. The outbox is a durable
  primitive, not a background job service.
- Exactly-once holds for effects recorded through `runIdempotentEffect`. An
  external system still benefits from receiving the stable key to dedupe the
  small window where a crash occurs before the key result is committed.
