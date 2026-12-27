# Lab operations depth

<!-- evidence: packages/lab-fleet/tests/drill.test.ts packages/lab-ops/tests/job-scheduler-race.test.ts packages/lab-optimize/tests/multi-objective.test.ts -->

This document covers the persistent campaign state, constrained
multi-objective search, atomic job claiming, and the deterministic fleet
health/rollback drill. Everything is offline: no network access, no hardware
I/O, no new runtime dependencies.

## Persistent campaign state and migrations

`packages/lab-campaign` stores resumable campaign state as plain JSON with
schema `dirgha.lab.campaign-state/2` (`schema_version: 2`):

```ts
interface CampaignRunState {
  schema: "dirgha.lab.campaign-state/2";
  schema_version: 2;
  campaign_id: string;
  objective: CampaignObjective;
  policy: "random" | "grid" | "kernel-ucb";
  seed: number;
  agent: string;
  policy_version: string;
  harness_version: string;
  started_at: string;
  status: "running" | "completed";
  history: ExperimentResult[];
  total_cost_cents: number;
  best_value: number | null;
  best_parameters: Record<string, number> | null;
  stopped_reason: CampaignStopReason | null;
  event_log: { type: string; payload: Record<string, unknown> }[];
  report_sha256: string | null;
}
```

API:

| Function | Behavior |
|---|---|
| `validateCampaignRunState(raw)` | Returns every structural and cross-field error (objective, history bounds/uniqueness, cost sum, best match, status/reason/report hash consistency) |
| `migrateCampaignState(raw)` | Validates v2 or deterministically migrates legacy `dirgha.lab.campaign-state/1` files to v2, computing best values, event log, and completed report hash |
| `saveCampaignState(path, state)` | Validates, writes a temp file beside the target, fsyncs it, then renames over the target |
| `loadCampaignState(path)` | Reads, parses, migrates legacy files, and validates; corrupt JSON or invalid states are refused |
| `restoreCampaignState(backup, target)` | Validates the backup completely before atomically replacing the target |

Saves are atomic, so a crash leaves the previous state bytes intact and never
exposes a half-written file. Migration is pure and idempotent: the same legacy
bytes always produce the same v2 state.

### Crash-resume

`runPersistentCampaign({ ...input, statePath, signal?, onCheckpoint? })` runs
the normal closed-loop campaign and checkpoints after each completed
experiment. On resume it:

1. loads and validates/migrates the state file and checks campaign identity
   (`campaign_id`, objective, policy, seed, agent/versions when supplied);
2. replays the deterministic optimizer over recorded history so the next
   proposal, proposal ID, and RNG state match an uninterrupted run;
3. replays the persisted event log into the evidence builder and continues;
4. finalizes with the same report, reproducibility manifest, and state bytes.

A cooperative `signal.aborted` check at experiment boundaries throws
`CampaignInterruptedError` after the checkpoint is saved. Resuming with the
same inputs yields byte-identical state and identical `report_sha256` to an
uninterrupted run, for grid, kernel-UCB, and seeded random policies.

Cost budgets stop cleanly with `stopped_reason: "budget_cost"` both before the
first experiment (`max_cost_cents: 0`) and mid-run; the stop survives resume
because history and total cost are persisted.

## Constrained multi-objective optimization

`packages/lab-optimize` exports deterministic multi-objective search:

```ts
const report = optimizeMultiObjective(space, evaluate, { budget: 96, seed: 7 });
```

- `space` declares parameter bounds, objectives (`maximize`/`minimize`), and
  optional constraints with a threshold and direction.
- Candidates come from a seeded, shifted Halton sequence over the bounds; the
  same seed and inputs produce byte-identical reports.
- Each evaluation returns `{ objectives, constraints? }`. Missing or
  non-finite objective values throw; constraint violations are recorded per
  sample and infeasible samples are excluded from the front.
- `paretoFront(samples, objectives)` and `dominates(left, right, objectives)`
  expose the pure dominance rules. Ties are kept because neither sample
  dominates.
- Report schema `dirgha.lab.multi-objective/1` contains `seed`, `budget`,
  `evaluated`, `feasible`, and the deterministically sorted `pareto` front.

## Scheduler atomic job claims

`packages/lab-ops` adds `JobScheduler`, an in-memory deterministic queue:

```ts
const scheduler = new JobScheduler();
const job = scheduler.enqueue({ campaign_id: "campaign-1", kind: "measure" });
const claimed = scheduler.claim(job.job_id, "worker-a");
```

`claim` and `claimNext` are synchronous and atomic: when two or more workers
race for the same queued job, exactly one wins and every loser receives
`JOB_ALREADY_CLAIMED`. `complete`, `fail`, and `requeue` require the claiming
worker (`JOB_NOT_OWNED` otherwise). Attempts are counted, job IDs default to
deterministic `job-000001` style IDs, and all returned records are defensive
snapshots.

## Fleet health/rollback drill

`packages/lab-fleet` adds `runFleetRollbackDrill(input)` for offline fixture
drills. It:

1. aggregates health with `aggregateFleetHealth` at the injected `now`;
2. drains every member whose status is not `healthy` (`degraded`,
   `unavailable`, or `unknown`), sorted by member ID;
3. plans a rollback from the current to the previous release with
   `planRollback`;
4. applies the rollback fail-closed with `rollbackFleetRelease`;
5. checks that the rollback applied, unhealthy members were drained, and every
   member is restored to the previous release target version.

Report schema `dirgha.lab.fleet-rollback-drill/1` is a pure function of its
inputs: repeated calls and reordered registry/state members produce
byte-identical JSON. A refused rollback returns `ok: false` with the input
state unchanged. No member is contacted and no hardware or network I/O occurs.

## Verification

From the repository root:

```sh
npx vitest run --config vitest.offline.config.ts packages/lab-optimize/tests/multi-objective.test.ts
npx vitest run --config vitest.offline.config.ts packages/lab-campaign/tests
npx vitest run --config vitest.offline.config.ts packages/lab-ops/tests/job-scheduler-race.test.ts
npx vitest run --config vitest.offline.config.ts packages/lab-fleet/tests/drill.test.ts
npx tsc --noEmit -p tsconfig.json
```

The tests cover crash-resume byte identity, seeded determinism, budget stops,
legacy schema migration, atomic save/restore, Pareto dominance and constraint
filtering, concurrent single-winner claims, and the fleet drain/rollback drill.
