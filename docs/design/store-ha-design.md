<!-- store-claim: proposed-design -->
# Postgres store and HA design (P2) — proposed, not implemented

- **Status:** Proposed design note for HA, 27 Dec 2026. The single-node,
  single-connection Postgres store shipped on 30 Dec 2026
  (`packages/control-plane/src/db/postgres/`, selected by
  `DIRGHA_DATABASE_URL` or Helm `database.type: postgres`); SQLite remains the
  default. Everything else here — the store port, migration tool, shared
  process state, replicas, leader election, RLS and failover — is still
  proposed, not implemented, and not claimed. The accepted decision remains
  [`docs/adr/0001-single-writer-sqlite.md`](../adr/0001-single-writer-sqlite.md):
  one active writer, no HA.
- **Scope:** the control-plane store (`packages/control-plane`), the Helm chart
  (`deploy/helm/dirgha/`), backup/restore, tenant isolation and the evidence
  needed before any Postgres or HA claim may appear in the repository.
- **Gate:** `scripts/check-store-claims.mjs` fails CI on any Postgres or HA
  claim while no Postgres driver exists. This note carries the
  `proposed-design` marker so the guard can tell a design note from a claim;
  the marker is only honoured while the file also says "not implemented" and
  "Proposed".

## 1. Why this exists

The control plane is single-writer SQLite through `node:sqlite`
(`packages/control-plane/src/db/repository.ts`, schema in
`packages/control-plane/src/db/schema.ts`). ADR 0001 records the consequences:
one active writer per database, no failover, and process-local coordination
for login throttles, rate limits, SSE replay, metrics, ACP session maps, OIDC
caches and billing scheduling. The Helm chart now runs one replica and rejects
`replicaCount > 1`, `database.type: postgres` and `hpa.maxReplicas > 1` at
render time.

An annual enterprise deployment needs a tested multi-replica data plane with
measured failover, tenant isolation and point-in-time recovery. This note is
the design and the acceptance bar for that work (roadmap workstream
STORE-HA-TRUTH P2). It does not authorize a driver, a Helm HA overlay or a
claim until the criteria in §7 pass.

## 2. Goals and non-goals

**Goals**

1. A Postgres repository adapter behind a real storage port, with the SQLite
   adapter kept as the default single-host store.
2. Versioned, checksummed migrations and a verified SQLite → Postgres data
   migration path.
3. Three stateless control-plane replicas with leader election for background
   work and automatic failover in under 30 seconds.
4. Tenant isolation proven by tests and row-level security, with zero
   cross-tenant leaks.
5. Point-in-time recovery (PITR) with measured RTO ≤ 30 minutes and RPO ≤ 5
   minutes (proposed targets; measured in a clean-room restore before they are
   published as commitments).
6. A committed chaos and load report with raw logs and reproducible commands.

**Non-goals**

- Multi-region active-active or a global control plane.
- Changing the receipt, approval or policy semantics; receipts stay
  offline-verifiable and digest-bound.
- A hosted service; this remains a self-hosted deployment shape.
- Any claim in docs, Helm values or comments before §7 passes.

## 3. Store port and Postgres driver

> Update 30 Dec 2026: a synchronous Postgres adapter now exists under
> `packages/control-plane/src/db/postgres/` and ships behind the existing
> repository surface. It is single-connection and single-replica. The pool,
> async store port, shared-state moves and HA items below remain proposed.

- **Port.** Extract a `ControlPlaneStore` interface from the concrete
  `Repository` in `packages/control-plane/src/db/repository.ts`: transactions,
  workspaces, members, tokens, sessions, approvals, receipts, audit, outbox,
  idempotency keys, durable runs, plans, billing and retention. Callers keep
  the same method signatures; SQLite remains the default adapter.
- **Driver.** Add the Postgres adapter under
  `packages/control-plane/src/db/postgres/` using a maintained Node driver
  (`pg` or `postgres`) with a bounded pool, TLS verification, statement
  timeouts, connection retry with jitter and `DIRGHA_DATABASE_URL` (DSN from a
  Secret, never from values). The adapter is selected by `database.type:
  postgres` only after the driver module exists.
- **SQL portability.** The outbox and idempotency schema is already written in
  portable SQL (`docs/architecture/OUTBOX-IDEMPOTENCY.md`): composite keys,
  `UNIQUE`, `ON CONFLICT DO NOTHING`, ISO-8601 timestamps. The Postgres adapter
  translates `?` binds to `$n`, uses `TIMESTAMPTZ`, `FOR UPDATE SKIP LOCKED`
  for claim selects and advisory locks for single-writer sections.
- **Concurrency invariants.** Receipt sequence numbers, approval quorum votes,
  idempotency keys, task claims and quota checks become atomic in Postgres
  transactions with unique constraints as the final arbiter. Conformance tests
  run the same suite against SQLite and Postgres (PGlite or a disposable
  Postgres service in CI).
- **Shared state.** Move the process-local state named in ADR 0001 into
  Postgres or a shared store: login throttles and rate limits, SSE replay and
  event fan-out, metrics aggregation, ACP session maps, OIDC caches, billing
  scheduling, durable runner leases and the outbox drainer. Workspace files
  move to object storage or an explicit stateful worker tier; the choice is an
  ADR before implementation.

## 4. Migrations and the SQLite → Postgres move

- **Schema migrations.** Forward-only, numbered SQL files with a checksum
  table (`schema_migrations`), applied at startup under an advisory lock or by
  a dedicated migration job. Expand/contract for zero-downtime upgrades:
  additive columns first, backfill, switch reads/writes, drop later. Every
  migration has a documented rollback or a forward-fix plan.
- **SQLite → Postgres migration tool.** `dirgha store migrate --to-postgres`
  (name illustrative) copies every table in dependency order inside one
  repeatable run, records row counts and per-table SHA-256 digests, verifies
  the receipt chain and approval digests after copy, and refuses to switch the
  deployment until verification passes. The SQLite file is kept read-only as
  the rollback point.
- **Rehearsal.** A production-scale synthetic dataset (at least 1M rows across
  workspaces, receipts, audit and outbox) is migrated and verified in CI or a
  scheduled job; the measured duration and checksums are committed with the
  migration report.

## 5. Leader election, failover and deployment shape

- **Stateless HTTP replicas.** Three replicas behind a Service, with
  readiness/startup probes on `/api/health`, graceful shutdown, rolling
  updates and PodDisruptionBudget `minAvailable: 2`. Session state, rate
  limits and caches live in Postgres so any replica can serve any request.
- **Single-writer background work.** Billing scheduler, outbox drainer,
  retention sweeps and other background jobs run only on the elected leader,
  using a Postgres advisory lock or a Kubernetes Lease with a fencing token.
  Workers re-check the fence before committing side effects so a paused old
  leader cannot duplicate a task or approval.
- **Failover.** On leader loss, a standby replica acquires the lease within
  the lease TTL (target ≤ 10 s) and the Service routes to healthy replicas;
  end-to-end failover target is under 30 seconds from kill to a successful
  write on the new leader. Database failover (managed Postgres or a primary +
  synchronous standby) follows the same target; the application reconnects
  with bounded retry and surfaces a clear degraded state instead of hanging.
- **Helm.** A new `values-ha.yaml` (not `values-enterprise.yaml`) sets
  `replicaCount: 3`, `database.type: postgres`, a DSN Secret reference,
  anti-affinity/topology spread, HPA and PDB. The chart's render-time guard is
  relaxed only when the driver module exists and the failover test passes;
  until then `values-enterprise.yaml` stays the non-HA single-replica overlay.

## 6. Tenant isolation, backup and PITR

- **Tenant isolation.** Every tenant-owned table carries `workspace_id` with a
  foreign key and an index. Postgres row-level security policies key on
  `current_setting('app.workspace_id')`, set with `SET LOCAL` inside each
  transaction; the application role is not the table owner and cannot bypass
  RLS. Separate roles exist for migrations, the application and read-only
  reporting. Per-tenant key derivation stays in the existing key hierarchy.
- **Isolation proof.** A cross-tenant test matrix exercises every
  workspace-scoped endpoint and repository query with two tenants and
  adversarial inputs (foreign `workspaceId`, stale tokens, demoted members,
  SCIM deprovisioning, artifact slugs, chat quota, approvals, receipts,
  exports). Acceptance is zero leaks, including under concurrent requests and
  after failover.
- **Backup and PITR.** Continuous WAL archiving to object storage plus base
  backups (pgBackRest or the managed provider's PITR), encrypted at rest,
  with retention and restore runbooks. A scheduled clean-room restore drill
  restores to a timestamp, starts the control plane against the restored
  database, verifies the receipt chain offline and records measured RTO/RPO.
  Proposed targets: **RTO ≤ 30 minutes, RPO ≤ 5 minutes**; they are targets
  until the drill measures them and the numbers are published with the raw
  log.

## 7. Acceptance criteria

All criteria are measured on a 3-replica deployment with a Postgres primary
and standby, in a clean environment, with raw logs committed to the evidence
pack. A green Helm render is never evidence.

| # | Criterion | Measure | Pass bar |
|---|---|---|---|
| A1 | 3-replica failover | Kill the leader pod and the database primary in separate runs; measure kill → first successful write on the new leader; repeat 10 times | **< 30 s** every run; no duplicate task, approval or billing execution |
| A2 | Cross-tenant isolation | Full endpoint/query matrix with two tenants plus adversarial inputs, concurrent load and post-failover replay | **0 leaks**; RLS enabled on every tenant table; app role cannot bypass RLS |
| A3 | PITR restore | Clean-room restore to a timestamp 5 minutes before a simulated loss; verify receipt chain offline | **RTO ≤ 30 m, RPO ≤ 5 m** (proposed; measured and reported) |
| A4 | Migration | SQLite → Postgres on production-scale synthetic data; row counts, digests, receipt chain; rollback rehearsal | 100% row/digest match; rollback verified; duration recorded |
| A5 | Chaos and load | Pod kill, node drain, DB failover, network partition, disk full, connection storm; sustained load at target RPS | No data loss beyond RPO; no split-brain writes; p95 latency and error budget recorded in the chaos/load report |
| A6 | Truth gate | `node scripts/check-store-claims.mjs` and the docs gates | Guard flips only when the driver module and adapter exist; every new claim cites the evidence above |

## 8. Phases and effort (roadmap estimate: 35 days + 90 days)

1. **ADR and port (2–3 days):** accept the storage port, driver choice,
   workspace-file storage and RLS model; supersede ADR 0001 only when the
   implementation starts.
2. **Driver and migrations (10 days):** Postgres adapter, conformance suite,
   checksummed migrations, SQLite → Postgres migration tool.
3. **Shared state and leader election (10 days):** move process-local state,
   advisory-lock/lease leader, fencing, graceful shutdown, rolling upgrade.
4. **Tenant isolation (5 days):** RLS policies, roles, cross-tenant matrix.
5. **PITR and restore (5 days):** WAL archiving, base backups, clean-room
   restore drill, measured RTO/RPO.
6. **Chaos and load (10 days):** failure injection, sustained load, report.
7. **Helm and docs (2 days):** `values-ha.yaml`, guard update, security
   questionnaire and trust docs updated with the measured evidence.

## 9. Risks and open questions

- **Managed vs self-hosted Postgres:** managed PITR and failover are faster to
  prove; self-hosted needs pgBackRest and a standby runbook. Decide in the
  ADR.
- **Workspace files:** object storage adds a dependency and credential
  surface; a shared volume keeps the stateful worker tier. Decide before the
  driver work.
- **RLS vs schema-per-tenant:** RLS keeps one schema and one migration path;
  schema-per-tenant isolates more strongly at higher operational cost. The
  cross-tenant matrix must pass either way.
- **Migration downtime:** expand/contract plus dual-write is more work than a
  maintenance window; the pilot can accept a window, an annual deployment
  likely cannot.
- **Cost:** three replicas, a managed Postgres with PITR and object storage
  raise the deployment floor; the Helm values must state the minimum.

## 10. What this note does not authorize

- No Postgres driver, adapter, migration tool or `values-ha.yaml` in this
  change.
- No change to `deploy/helm/dirgha/values-enterprise.yaml`: it stays the
  non-HA, single-replica, SQLite overlay.
- No Postgres or HA claim in README, docs, trust pages, the security
  questionnaire or Helm comments until A1–A6 pass and the evidence is linked.
- ADR 0001 remains accepted until a new ADR supersedes it.
