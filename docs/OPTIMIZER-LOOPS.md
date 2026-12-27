# Optimizer Loops (AV10)

<!-- evidence: src/cli/subcommands/__tests__/lazy-manifest.test.ts src/cli/subcommands/__tests__/optimize.test.ts -->

Performance, database/schema, and infrastructure optimizer loops that produce
measured findings and **approval-gated drafts**. Nothing in this surface
auto-applies, pushes, tags, or publishes. Every draft starts in
`status: "pending_approval"` with a digest binding its payload.

## CLI

```bash
dirgha optimize bench --fixture --repetitions 5 --min-improvement 0.02 --json
dirgha optimize bench <repo> --target <relative-path> --candidate <file>
dirgha optimize db <dir> --json
dirgha optimize infra <dir> --json
dirgha optimize apply <proposal.json> --approver <name> [--target <dir>]
```

`optimize` also has the `perf` alias. All commands accept `--json`.

## 1. Benchmark hill-climb (`src/optimize/benchmark.ts`, `hill-climb.ts`)

- A benchmark command runs N times (default 5, minimum 3 for a decision). Its
  last stdout line must be JSON: `{ "metric": number, "unit"?: string,
  "checksum"?: string|number }`. Lower metric values are better.
- Samples are summarized as median / p50, min, max, and median absolute
  deviation (MAD). The campaign records measured baseline and candidate numbers
  and the comparison summary.
- A candidate is accepted only when its median improves **above** the noise
  floor:

  ```text
  improvement = (baselineMedian - candidateMedian) / baselineMedian
  noiseFloor  = max(minRelativeImprovement,
                    noiseMultiplier * meanMad / baselineMedian)
  accept when improvement > noiseFloor and candidateMedian < baselineMedian
  ```

- Rejected claims carry a named reason: `below_noise_threshold`,
  `no_improvement`, `regressed`, `correctness_mismatch` (checksum changed),
  `insufficient_repetitions`, `invalid_metric`, `benchmark_failed`, or
  `benchmark_invalid_output`. A candidate that lowers its metric by returning
  the wrong checksum is rejected.
- Baseline and candidate runs execute in throwaway detached git worktrees. The
  target checkout is not modified. The best verified candidate becomes a draft
  proposal whose unified diff is staged in its isolated worktree.
- The deterministic fixture repo (`createFixtureBenchmarkRepo`) uses a
  work-unit metric plus checksum, so tests do not depend on wall-clock timing.

## 2. DB / schema migration audit (`src/optimize/db-audit.ts`)

Deterministic scanning of fixture `.sql` files (files or a directory tree):

- `missing_index` — a `WHERE` predicate references a column with no supporting
  `CREATE INDEX` or primary/unique constraint; suggests
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS ...`.
- `full_table_scan` — `SELECT` without `WHERE`/`LIMIT`, `SELECT *` without a
  bound, or a leading-wildcard `LIKE '%...'`.
- `destructive_migration` — `DROP`, `TRUNCATE`, `ALTER TABLE ... DROP`,
  `ALTER COLUMN ... TYPE`, or renames without an explicit safety marker
  (`-- safety: backup|expand-contract|approved`).
- `unbounded_write` — `DELETE` or `UPDATE` without a `WHERE` clause.

The audit emits a deterministic draft migration (`optimizer-draft.sql`) with
suggested index statements and expand-contract notes, pending approval.

## 3. Kubernetes / Terraform audit (`src/optimize/infra-audit.ts`)

Deterministic scanning of fixture Kubernetes YAML and Terraform files:

- Kubernetes: missing CPU/memory `resources.limits`, mutable `:latest` or
  untagged images, open `0.0.0.0/0` / `::/0` CIDRs, missing `spec.replicas`,
  and missing `PodDisruptionBudget` for workloads.
- Terraform: open ingress CIDRs, public storage/database exposure, disabled
  `storage_encrypted`, and oversized `instance_type` classes (right-sizing
  draft with a placeholder target).
- Findings include severity, path/line, evidence, and a suggested fix. The
  audit emits a deterministic unified-diff patch (`infra-draft.patch`) using
  explicit placeholders (`:pinned`, `10.0.0.0/8`, private ACLs, right-sized
  instance). Review placeholders before applying.

## 4. Approval gate (`src/optimize/approval.ts`)

- `createOptimizationDraft` computes a SHA-256 digest over the draft payload.
- `applyApprovedDraft(draft, decision, { targetRoot })` fails closed:
  - no decision, rejected decision, or empty approver → `approval_required`;
  - tampered draft → `invalid_draft`;
  - decision digest not matching the draft → `approval_mismatch`;
  - otherwise applies the patch with `git apply` (or writes a safe relative
    file for content drafts) and returns `{ applied: true, pushed: false }`.
- There is no push, tag, publish, or auto-apply path in these modules.

## Tests

Targeted suites:

```bash
npx vitest run src/optimize/__tests__ \
  src/cli/subcommands/__tests__/optimize.test.ts \
  src/cli/subcommands/__tests__/lazy-manifest.test.ts
npx tsc --noEmit -p tsconfig.json
```

Coverage includes accepted measured improvement, noise/regression/checksum
rejections, deterministic DB flags and draft, K8s/Terraform findings and
draft patch, approval gate failures, no-auto-push behavior, and CLI wiring.
