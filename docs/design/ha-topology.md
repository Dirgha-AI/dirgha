# High-availability reference topology

<!-- evidence: scripts/__tests__/ha-topology-doc.test.mjs -->
<!-- store-claim: proposed-design -->

<!-- evidence: scripts/__tests__/ha-topology-doc.test.mjs -->

Status: **Proposed design, not implemented — target state design**. This page
is a short topology summary companion to [store-ha-design.md](store-ha-design.md)
(the fuller Postgres store and HA design note). It documents the reference topology for
running the Dirgha control plane with no single point of failure. Components
described as *target state* are not shipped in this repository yet; the
current single-host baseline is described first so the gap is explicit.

## Current baseline (shipped)

- One control-plane process on one host with a single-writer SQLite database
  ([ADR 0001](../adr/0001-single-writer-sqlite.md)); there is no automatic
  failover (`ops/sla-schedule.json` records `single host, single-writer SQLite,
  no automatic failover`).
- Recovery is a backup-and-restore exercise: `scripts/backup-control-plane.mjs`,
  `scripts/restore-control-plane.mjs` and the measured drill in
  [RTO-RPO-DRILL.md](../operations/RTO-RPO-DRILL.md) (same-host, ~203 MB database: median
  1,166 ms from `SIGKILL` to healthy, 5 runs).
- `GET /api/health` and `GET /api/v1/health` exist for load-balancer and
  deploy probes (`packages/control-plane/src/health/routes.ts`).
- The SQLite-to-PostgreSQL migration path is documented in
  [DB-MIGRATION.md](../DB-MIGRATION.md); moving the control-plane store to
  PostgreSQL is a prerequisite for the topology below.

## Target topology (not yet shipped)

```mermaid
flowchart LR
  C[Clients] --> LB[Load balancer<br/>health-checked]
  LB --> A1[Control plane A<br/>stateless]
  LB --> A2[Control plane B<br/>stateless]
  A1 --> PG[(PostgreSQL primary)]
  A2 --> PG
  PG -->|synchronous replication| S[(Standby, hot)]
  PG -->|asynchronous read replica| R[(Read replica)]
  A1 --> OBJ[(Object storage<br/>workspace files, receipts)]
  A2 --> OBJ
  A1 --> SM[Secret manager]
  A2 --> SM
```

| Component | Target state requirement | Failure domain |
| --- | --- | --- |
| Load balancer | Health-checks `/api/health`, removes unhealthy instances, terminates TLS | Zone A |
| Control plane instances | Two or more stateless instances behind the load balancer, no local disk state | One per zone |
| PostgreSQL primary | Single writer in zone A with synchronous standby in zone B | Zone A |
| PostgreSQL standby | Hot standby promoted on primary failure | Zone B |
| Object storage | Versioned bucket replication for workspace files and receipts | Region or provider |
| Secret manager | Replicated secret store (`DIRGHA_MASTER_KEY`, provider keys) | Zone A and B |
| Receipt store | Append-only `dirgha.receipt/v1` envelopes in object storage, replicated | Region |

## Failure domains and failover (target state)

| Failure | Detection | Expected behaviour (target) |
| --- | --- | --- |
| One control-plane instance dies | Load-balancer health check on `/api/health` fails | Traffic moves to the surviving instance; no data loss because instances hold no local state |
| One availability zone is lost | Health checks and database standby signal | Standby database is promoted; a control-plane instance starts in the surviving zone |
| PostgreSQL primary fails | Managed failover or promotion runbook | Synchronous standby is promoted; target RPO is zero acknowledged commits, target RTO is the promotion time (set by the chosen managed service) |
| Object storage region outage | Provider replication lag and health signal | Reads and writes served from the replica; target RPO is the replication lag |
| Secret store outage | Health probe | Running instances keep serving; new starts wait for the secret store rather than starting with an empty key |

All numbers in this table are **targets**, not measured results. The only
measured recovery number in this repository is the single-host drill in
[RTO-RPO-DRILL.md](../operations/RTO-RPO-DRILL.md).

## Data replication (target state)

- **Database:** the PostgreSQL migration path in
  [DB-MIGRATION.md](../DB-MIGRATION.md) moves the control-plane store off
  SQLite; synchronous replication to a hot standby gives zero-acknowledged-write
  loss on primary failover, and an asynchronous replica serves read-only
  queries.
- **Workspace files and receipts:** stored in versioned object storage with
  cross-region replication instead of host-local directories; receipts stay
  `dirgha.receipt/v1` envelopes signed offline.
- **Secrets:** kept in the secret manager and injected at instance start; no
  secret is baked into an image or committed to the repository.

## Health checks (target state)

| Probe | Endpoint or command | Used by |
| --- | --- | --- |
| Liveness | `GET /api/health` | Load balancer and orchestrator restart policy |
| Readiness | `GET /api/v1/health` returning `{ checks: { database: "ok" } }` | Load balancer, so an instance is removed while its database is unreachable |
| Database replication | Primary/standby replication lag metric | Alerting; stale standby blocks promotion |
| Backup restorability | `scripts/backup-control-plane.mjs` then `scripts/restore-control-plane.mjs` | Quarterly drill and after schema changes |
| SLOs | Receipt-derived latency and availability measurement (target state harness) | Status dashboard ([SLO.md](../operations/SLO.md), [STATUS-PAGE.md](../operations/STATUS-PAGE.md)) |

## Testability

- The current health routes and backup/restore scripts are exercised by the
  repository tests and the drill above.
- Every row marked *target state* is a requirement for the first HA
  deployment; it is not a claim about the shipped product. A statement here
  becomes a shipped claim only after a drill on a multi-host deployment records
  the measured result.
