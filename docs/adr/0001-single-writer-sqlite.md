# ADR 0001: Keep the control plane single-writer on SQLite

- Status: accepted
- Date: 16 December 2026
- Scope: control-plane deployment and repository architecture
- Update 30 Dec 2026: a single-node, single-connection Postgres store is now
  available as an opt-in through `DIRGHA_DATABASE_URL` (SQLite stays the
  default). The single-active-writer decision and the no-HA rule are unchanged;
  multi-replica HA still requires all six gates below.

## Context

The control plane constructs one synchronous `node:sqlite` repository and has
no storage-port or second dialect (`src/server.ts`, `src/config.ts`,
`src/db/repository.ts`). Schema migrations and repository queries use SQLite
semantics directly. Workspace files live beside the database, and several
operational stores access `repo.db` directly.

Multi-instance correctness is not provided by adding replicas around this
storage. Login throttles, rate limits, SSE replay, metrics, ACP session
maps, OIDC caches, and billing scheduling are process-local. Background billing
and notification work is not coordinated through a durable queue. Concurrent
quota checks and first-use signing-key creation are not atomic.

The Compose deployment already describes its actual topology: one container,
one SQLite writer, a durable volume, and no failover.

## Decision

Support **one active control-plane writer per SQLite database**. Do not run
multiple active instances against the same database or claim high availability
for the current release line.

Use the existing single-host topology with scheduled off-host backups and a
tested restore procedure. A restart is recovery from a process failure, not HA.

True HA requires a separate implementation project with all of the following:

1. A Postgres implementation behind a real repository port, including migration
   and conformance tests.
2. Shared rate limiting, event fan-out/replay, metrics, and cache invalidation.
3. Durable jobs/outbox and single-writer or leased background workers.
4. Shared workspace-file storage or an explicit stateful worker tier.
5. Atomic quota, key-creation, approval, and task-claim semantics proven under
   concurrent requests.
6. A failover exercise with no duplicate task or approval execution and a
   backup/restore exercise under load.

Until those gates pass, HA remains explicitly unsupported. This ADR does not
authorize a replica configuration. (The opt-in single-node Postgres store added
on 30 Dec 2026 is one writer in one process, not a replica configuration.)

## Consequences

- The reference Compose topology remains the supported deployment.
- Operators get an honest availability limit instead of an unsafe scaling guide.
- Backup/restore remains a release gate because host loss is not automatically
  tolerated.
- Tenant authorization fixes can proceed independently; they do not imply HA.
- Future HA work must replace process-local coordination rather than hide it
  behind a load balancer.

## Threat and cost trade-off

The principal availability threats are process crash, disk failure, and host
loss. Restart and off-host backup mitigate the first two only when an operator or
scheduler acts; they do not provide automatic failover. Adding replicas without
shared coordination would introduce split rate limits, missed SSE events,
duplicate billing work, and possibly duplicate task or approval execution.

A correct HA system adds Postgres operations, migration testing, shared event
coordination, durable workers, load-balancer routing, and failover exercises.
That ongoing cost is not justified for the current single-host pilot topology.
The accepted cost is explicit downtime during host recovery and a tested restore
runbook, rather than an unsafe multi-writer database.

## Evidence

- `deploy/compose/docker-compose.yml`
- `deploy/compose/README.md`
- `packages/control-plane/src/server.ts`
- `packages/control-plane/src/db/repository.ts`
- `packages/control-plane/src/db/schema.ts`
- `packages/control-plane/src/events/bus.ts`
- `packages/control-plane/src/chat/opencode-bridge.ts`
- `packages/control-plane/src/billing/scheduler.ts`
