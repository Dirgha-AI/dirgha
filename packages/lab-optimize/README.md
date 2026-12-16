# Dirgha Lab optimization

`@dirgha/lab-optimize` provides deterministic, dependency-free proposal policies and instrument schedule optimization for closed-loop Lab campaigns. It performs no network, hardware, or file-system access.

## API

```ts
import {
  createOptimizer,
  GridPolicy,
  KernelUCBPolicy,
  RandomPolicy,
  type OptimizationPolicyBase,
} from "@dirgha/lab-optimize";

const optimizer: OptimizationPolicyBase = createOptimizer("random", 42);
const proposal = optimizer.propose(objective, history, {});
```

`createOptimizer(policy, seed?)` accepts `"random"`, `"grid"`, `"kernel-ucb"`, or an existing `OptimizationPolicyBase`. The seed configures random and UCB candidate generation; grid ordering is inherently deterministic.

Policies can also be constructed directly:

```ts
new RandomPolicy({ seed: 42, duplicateAttempts: 128 });
new GridPolicy();
new KernelUCBPolicy({
  seed: 42,
  exploration: 0.5,
  lengthScale: 0.25,
  regularization: 1e-6,
  candidateCount: 256,
});
```

## Policies

- **RandomPolicy** uses a seeded Mulberry32 PRNG and uniform samples within each bound. It rejects points already present in history or proposed by the same instance, with a bounded retry count.
- **GridPolicy** builds a Cartesian grid with an equal number of levels per parameter, choosing the largest level count whose full grid does not exceed `max_experiments`. Parameter names are sorted lexicographically and the last parameter varies fastest. Observed grid points are skipped.
- **KernelUCBPolicy** normalizes parameters to `[0, 1]`, fits RBF kernel ridge regression to direction-adjusted history values, and maximizes `mean + exploration * standard_deviation` over deterministic Halton and coordinate-anchor candidates. Equal acquisitions are resolved by lexicographic parameter order.

## Schedule optimization

`optimizeSchedule(tasks, instruments)` assigns `{ task_id, instrument_id, duration_s }` tasks to a pool of `instruments` interchangeable units and returns:

```ts
{
  schema: "dirgha.lab.schedule-optimization/1",
  makespan_s: 8,
  assignments: [
    { task_id: "t1", instrument_id: "reader-1", starts_at_s: 0, ends_at_s: 3 },
    // ...
  ],
}
```

Unit labels start from the tasks' distinct instrument IDs (sorted) and are padded with unused `instrument-<n>` labels when the pool has spare capacity. Every task must fit the pool, so the instrument count must cover every distinct ID.

Two list-scheduling heuristics are evaluated: longest processing time first (ties by `task_id`) and input order. The plan with the smaller makespan is returned; LPT wins ties, so results are reproducible. Among equally idle units, a task prefers its own instrument. `validateScheduleOptimization(plan)` structurally validates the output, including non-overlap per instrument and makespan consistency. Invalid tasks or instrument counts throw `ScheduleOptimizationInputError`.

## Validation and reproducibility

All built-in policies validate the campaign objective and every `ExperimentResult` before proposing. History must contain exactly the objective's parameter names, with finite values inside their bounds and unique experiment IDs. Invalid input throws a descriptive `Error`; empty history is valid.

Every returned parameter vector is clamped to the objective bounds. Generated proposal IDs are deterministic and unique within an optimizer instance. A caller may supply `context.proposal_id`; reusing an explicit ID on the same instance is rejected. Recreating an optimizer with the same seed and replaying the same inputs reproduces the same proposal sequence.

When a finite grid is exhausted, or random duplicate rejection is exhausted, a policy may repeat a parameter vector because no unused candidate remains in its search space. Proposal IDs remain unique.

## Offline verification

```bash
npx tsc -p packages/lab-optimize/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-optimize/tests
```
