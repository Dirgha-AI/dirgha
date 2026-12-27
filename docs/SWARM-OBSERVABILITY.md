# Swarm observability and spend

<!-- evidence: packages/control-plane/test/avatar-observability.test.ts packages/control-plane/test/route-coverage.test.ts packages/control-plane/test/openapi.test.ts packages/control-plane/test/avatar-relays.test.ts packages/control-plane/test/relay-p1.test.ts packages/control-plane/test/avatars-wave2-acceptance.test.ts -->

Swarm observability is the read-only cost, budget, stop-reason and latency
projection for Avatars, teams and relay loops. It is derived from existing
workspace records with no second ledger and no schema migration:

| Source | Used for |
|---|---|
| `avatars.spent_cents` / `avatars.budget_cents` | Direct Avatar spend, budget status, per-Avatar and per-team cost |
| `avatar_teams` / `avatar_team_members` | Team attribution (a team owns its member Avatars' spend and their relay loops) |
| `avatar_relays.budget_cents` / `spent_cents` | Per-swarm budget status and reported spend |
| `avatar_relay_legs` | Per-step cost (`leg_budget_cents` per leg), step status, leg timing |
| `automation_runs` / `automation_run_events` | Run status, attempts, run latency and per-step audit events |
| `avatar_relay_events` | Stop conditions (`relay_budget_parked`, `relay_loop_completed`) and loop audit |

The current implemented swarm unit is the single-slot relay loop; multi-slot
fan-out is a separate roadmap item. The projection is deliberately honest about
what exists today: there is no token-level model usage table, so "usage" here
is metered spend plus counts of Avatars, teams, swarms, steps and runs.

## Cost ledger and reconciliation

Each relay leg is charged `avatar_relays.leg_budget_cents` when it is enqueued,
so the derived ledger has two entry kinds:

- `relay_step` — one entry per relay leg, cost `leg_budget_cents`, attributed to
  the relay and its bound Avatar (and that Avatar's teams).
- `avatar_usage` — one entry per Avatar with direct metered spend, cost equal
  to `avatars.spent_cents` (written by `POST /avatars/:aid/usage`).

The snapshot exposes `reconciliation`:

- `ledgerCents`: sum of all derived ledger entries.
- `avatarSpentCents` + `relaySpentCents` = `expectedCents`: sum of the stored
  Avatar and relay spend columns.
- `differenceCents = ledgerCents - expectedCents`; `balanced` is
  `differenceCents === 0`.
- `bySwarm` compares each relay's ledger step sum with its stored `spent_cents`.
- `byAvatar` compares each Avatar's direct + bound-relay ledger with the stored
  Avatar and bound-relay spend.
- Each team carries its own `reconciliation` block (member Avatar direct spend
  plus member-bound relay spend). Teams can share members, so per-team totals
  can overlap; workspace totals come from the deduplicated ledger.

A healthy workspace reconciles to exactly zero. A non-zero difference is
surfaced rather than hidden, which makes ledger drift visible.

## Budget status

Every Avatar and every swarm reports:

```json
{
  "capCents": 100,
  "usedCents": 25,
  "remainingCents": 75,
  "uncapped": false,
  "exceeded": false,
  "utilization": 0.25
}
```

- A cap of `0` means uncapped: `remainingCents` and `utilization` are `null`,
  and `exceeded` is `false`.
- `remainingCents` is clamped at zero.
- `exceeded` is true when a positive cap is reached or surpassed
  (`usedCents >= capCents`) — further spend is refused by the Avatar usage
  route (`409`) or the relay parks at enqueue time.
- Team and workspace budgets are aggregates: `capCents` sums positive caps,
  `usedCents` sums all component spend, `remainingCents` sums remaining amounts
  of capped components, and `exceeded` is true if any capped component is
  exceeded. `components`, `cappedComponents` and `uncappedComponents` show the
  composition so a mixed capped/uncapped aggregate is not misread as a single
  pooled cap.

## Stop reasons

Swarm `stopReason` is derived from the terminal relay status and journal:

| Relay status | Stop reason |
|---|---|
| `active` | `null` |
| `parked` | `budget` |
| `target_hit` | `target_hit` |
| `completed` | `max_legs` (or `target_hit` when the completion event says so) |
| `cancelled` | `cancelled` |
| `failed` | `failed` |

The workspace, team and snapshot `stopReasons` object counts each bucket plus
`active` and `total`. A relay that was parked and later reactivated by an
approved raise-budget is `active` and contributes no stop reason.

## Latency and SLA

Per-step latency prefers the linked automation run's
`started_at → finished_at`; when the run has not finished it falls back to the
leg's `created_at → finished_at`. The summary reports `samples`, `avgMs`,
`p50Ms`, `p95Ms`, `p99Ms` and `maxMs` using nearest-rank quantiles over the
observed steps.

The SLA summary uses a 300,000 ms (5 minute) p95 target:

- `within` when `p95Ms <= targetP95Ms`
- `breach` when `p95Ms > targetP95Ms`
- `insufficient_data` when no step has a measurable latency

## API

All routes are workspace-scoped under `/api/v1/workspaces/:wid`.

| Method | Path | Role | Notes |
|---|---|---|---|
| `GET` | `/avatar-observability` | `viewer` | Dashboard snapshot: totals, reconciliation, budgets, stop reasons, latency/SLA, per-swarm/team/Avatar summaries and up to 1,000 steps (`stepsTruncated` flags the cap) |
| `GET` | `/avatar-observability/export?format=json` | `admin` | Full snapshot plus complete cost ledger and sanitized audit events (relay journal + relay-bound automation run events), `Content-Disposition: attachment` |
| `GET` | `/avatar-observability/export?format=csv` | `admin` | Cost ledger as RFC 4180 CSV (CRLF, formula-injection neutralization), one row per ledger entry |

`format` defaults to `json`; any other value is a `400`. Another workspace's
data is unreachable because every query filters on the path workspace id, and
non-members receive `403`.

### CSV columns

`workspaceId, kind, scope, entryId, swarmId, swarmName, avatarId, avatarName,
teamIds, stepId, stepNumber, runId, status, verdict, runStatus, attempt,
costCents, latencyMs, createdAt, finishedAt`

`teamIds` is `|`-separated. Numeric columns are emitted as numbers; text cells
are redacted and escaped.

## Redaction and secret boundaries

The snapshot, JSON export and CSV export never select evaluator commands or
arguments, goal prompts, Avatar instructions, artifact bodies or lease/hook
token hashes. On top of field selection, all output passes through redaction:

- Credential-shaped strings (`drg_…`, `sk-…`, `gh[pousr]_…`, JWTs, `Bearer …`,
  and `key=value` patterns for token/secret/password/api-key) become
  `[REDACTED]`.
- Sensitive object keys (token, secret, password, authorization, cookie,
  api-key, private-key, credential, instruction and their snake/camel variants)
  are dropped recursively from audit event data.

The audit event journal includes relay events and automation run events bound
to relay legs, bounded to the newest 2,000 events with `truncated` and
`eventCount` reported when capped.

## Verification

```sh
cd packages/control-plane
node --test --test-reporter=spec test/avatar-observability.test.ts
node --test --test-reporter=spec test/route-coverage.test.ts test/openapi.test.ts
```

The slice tests cover reconciliation to exact fixture totals (±0), budget status
math, all three stop reasons, JSON and CSV exports, redaction/no-secret
leakage, and RBAC/workspace scoping. Existing relay and Avatar budget-stop
paths remain covered by `test/avatar-relays.test.ts`, `test/relay-p1.test.ts`
and `test/avatars-wave2-acceptance.test.ts`.
