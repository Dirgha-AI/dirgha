# Dirgha Lab benchmark lane

`@dirgha/lab-bench` runs deterministic, offline minimization benchmarks and compares optimization policies. It uses only Node built-ins and the existing `@dirgha/lab-contracts` campaign types. It never contacts hardware or the network.

## Objectives

- `quadratic`: sum of squared distances from zero, or from `objective_spec.optimum`.
- `noisyQuadratic`: the same quadratic plus seeded Gaussian noise derived from the run seed and zero-based experiment index.
- `rosenbrock`: the classic two-dimensional Rosenbrock function.

Bounds are required. `optimum` coordinates follow alphabetically sorted bound names. All benchmark objectives minimize, and a target is reached when `value <= target`.

```ts
import {
  comparePolicies,
  createObjective,
  quadratic,
  rosenbrock,
  runBenchmark,
  verifyReproducibility,
} from "@dirgha/lab-bench";

const objective_spec = {
  kind: "quadratic" as const,
  metric: "squared_error",
  direction: "minimize" as const,
  bounds: { x: { min: -2, max: 2 }, y: { min: -2, max: 2 } },
  optimum: [0, 0],
  target: 0.01,
  max_experiments: 25,
  max_cost_cents: 100,
};

const report = await runBenchmark({
  policy: "random", // or "grid", or a custom BenchmarkPolicy
  objective_fn: createObjective(objective_spec),
  objective_spec,
  seed: 42,
  cost_per_experiment: 2,
});

const repeated = await runBenchmark({
  policy: "random",
  objective_fn: createObjective(objective_spec),
  objective_spec,
  seed: 42,
  cost_per_experiment: 2,
});
verifyReproducibility(report, repeated).ok; // true
```

`runBenchmark` executes a pure policy/objective twice and returns the first trace with a measured `reproducibility_ok`. Policies must not retain mutable run state. Built-in random and grid policies are stateless. The default cost is zero cents per experiment; proposal-specific `cost_cents` values are also supported.

## Custom policies

```ts
import type { BenchmarkPolicy } from "@dirgha/lab-bench";

const centerPolicy: BenchmarkPolicy = {
  id: "center",
  version: "1.0.0",
  propose({ objective_spec }) {
    return {
      parameters: Object.fromEntries(
        Object.entries(objective_spec.bounds).map(([name, bound]) => [
          name,
          (bound.min + bound.max) / 2,
        ]),
      ),
      rationale: "evaluate the bound center",
    };
  },
};
```

Returning `null` requests `policy_stop`. Invalid proposals stop with `proposer_failure`; a thrown or non-finite objective result stops with `instrument_failure`.

## Reports and comparison

Reports include `best_value`, `experiments_to_target`, `cost_to_target`, `total_cost_cents`, `stopped_reason`, `reproducibility_ok`, the full experiment trace, best parameters, and a canonical SHA-256 trace digest. Target metrics are `null` when the target is not reached.

`comparePolicies(policies, seeds, objective_fn, objective_spec)` returns per-policy aggregates and a winner. When a target exists, ranking prioritizes target hit rate, then mean experiments and cost to target. Without a target, it ranks mean best value, then mean experiments and total cost. Ties use the policy id for a deterministic result.

`verifyReproducibility(a, b)` compares run identity, canonical experiment sequences, and benchmark metrics, returning an `ok` flag and specific differences.

## lab-optimize integration

Built-in `random` runs use `RandomPolicy` from `@dirgha/lab-optimize`, with a fresh optimizer created for each execution so repeat verification starts from identical state. External `OptimizationPolicyBase` instances are accepted directly and adapted to the benchmark context. Because those optimizers are stateful, reusing one instance across independent runs may correctly produce `reproducibility_ok: false`; use the `"random"` string or a fresh instance for repeatable runs.

The local grid policy remains benchmark-specific: it supports configurable grid density and requests `policy_stop` at exhaustion instead of repeating grid points.

## Composite benchmark suite

`runLabBenchmarks()` runs three deterministic benchmarks and returns one sorted report:

```ts
import { runLabBenchmarks, validateLabBenchmarkReport } from "@dirgha/lab-bench";

const report = await runLabBenchmarks({ generated_for: "offline" });
// { schema: "dirgha.lab.benchmark-report/1", generated_for, scheduling, optimization, evidence }
validateLabBenchmarkReport(report); // [] when the shape is valid
```

- **Scheduling** (`runSchedulingBenchmark`): evaluates FIFO, SPT and LPT list scheduling on a fixed two-instrument fixture and reports makespan, utilization and per-instrument busy/idle seconds. Tasks are non-preemptive; each is placed on the earliest-free instrument with ties going to the smallest instrument id. `evaluateSchedulingFixture` accepts any validated fixture and `validateSchedulingFixture` rejects malformed ones.
- **Optimization** (`runOptimizationBenchmark`): runs the existing `random`, `grid` and `kernel-ucb` policies on the existing quadratic and Rosenbrock objectives over fixed seeds `[7, 11]`. Each policy/objective entry reports the best value, total evaluations and a SHA-256 digest of the per-seed trace summary, so a changed trace is visible immediately. `optimizationSectionSha256` digests the whole section.
- **Evidence throughput** (`runEvidenceThroughputBenchmark`): canonicalizes and hashes a fixed synthetic evidence manifest repeatedly. `operations` and `canonical_sha256` are deterministic; `elapsed_ms` is measured data and must never be asserted on.

Everything in the report is deterministic except `evidence.elapsed_ms`, which is why no test compares it.

## Offline verification

```powershell
npx tsc -p packages/lab-bench/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-bench/tests
```
