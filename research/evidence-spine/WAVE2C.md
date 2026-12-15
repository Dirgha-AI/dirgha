# Wave 2c - CLI Integration and Remaining Fixes

- Branch: `feat/2.1.12-evidence-spine`
- Worktree: `/tmp/opencode/dirgha-evidence`
- Base: `261c9bd9a` (Wave 2b)
- 12 workers, disjoint files.

## Rules

1. Own only your assigned files.
2. Read `research/evidence-spine/COORDINATION.md`, `WAVE2.md`, `WAVE2B.md` and the relevant review under `research/evidence-spine/reviews/` first.
3. Keep existing public exports stable; prefer additive changes and aliases. Other workers import these modules concurrently.
4. Style: ESM, NodeNext, `.js` extensions, single quotes, semicolons, 2 spaces, strict TS. Apache-2.0 header on new files.
5. Offline, deterministic tests. No network, no real model calls.
6. Run only your own tests:
   `cd /tmp/opencode/dirgha-evidence && npx --no-install vitest run <your test paths>`
7. Do not run the full suite or `tsc`. Do not commit or push.
8. No new dependencies.
9. Report files, tests, deviations.

## Contracts

### 1. `src/cli/subcommands/eval.ts` + `src/cli/subcommands/index.ts` + `src/cli/subcommands/__tests__/eval.test.ts`

Implement the `dirgha eval` verb and register it in the manifest (you are the only owner of `index.ts` this wave).

```
dirgha eval run <suite.json> [--model M] [--out report.json] [--trajectories dir] [--budget-usd N] [--gate smoke|release|rsi]
dirgha eval gate <baseline-report.json> <candidate-report.json> [--preset smoke|release|rsi]
dirgha eval report <report.json> [--json]
dirgha eval replay <trajectories.jsonl> [--json]
```

`run` lazy-imports the agent-loop executor and runs `loadEvalSuite` -> `toEvalTasks` -> `runEvalSuite` (budget from `--budget-usd`), writes the report with `writeReport` and the trajectories with `writeTrajectoriesJsonl`, and applies `evaluateGate` when `--gate` is given (non-zero exit on gate failure). `gate`, `report` and `replay` are pure and must not import providers/kernel. Keep the module import weight low. Tests cover help, arg errors, gate pass/fail from fixture reports, report rendering and replay; do not exercise a live model run.

### 2. `package.json`

Add scripts only, no version or dependency changes: `eval`, `eval:smoke`, `eval:gate`, `bench:capability`. Point them at `bin/dirgha.mjs eval ...` and `bench/capability-bench.mjs`. Keep valid JSON and the existing script order style.

### 3. `src/eval/index.ts`

Add the missing `export * from './trajectory-io.js';`. Verify with a one-off import that the export count increases and there are no duplicate names; report the count. Do not edit other files.

### 4. Type unification: `src/eval/types.ts`, `trajectory.ts`, `budget.ts`, `verifier.ts`, `suite.ts` + affected tests

Implement the API-review must-fixes without breaking imports:

- Add `EvalUsage { inputTokens; outputTokens; costUsd }` to `types.ts`; make `TrajectoryUsage` and the budget usage shape reuse it (keep the old names as aliases/re-exports).
- Add `ArtifactCheck { path; containsAnyOf?; excludes?; maxBytes? }` to `types.ts`; `verifier.ts` and `suite.ts` import it (re-export from `verifier.ts` for compatibility).
- Extend `EvalTask` with optional `acceptCommand?: string` and `tags?: string[]`; `toEvalTasks` must pass them through instead of dropping them.
- Shared duplicate-task-id policy: document it in `types.ts`, keep `report-diff.ts` and `gate.ts` throwing, and make the suite loader reject duplicates (already does).

Run the tests for every file you touch (types has no test; run trajectory, budget, verifier, suite, report-diff, gate).

### 5. `src/eval/dataset.ts` + test

Wrap `readFile` errors in `verifyDatasetChecksum` in `DatasetManifestError`, matching the rest of the module. Update the pinned ENOENT test. No path-safety change.

### 6. `src/eval/redact.ts` + test

Add cookie-header redaction (`Cookie:` and `Set-Cookie:` values) and remove the `monkey: banana` false positive without losing real `*_KEY`/`*_TOKEN` matches. Keep all existing patterns and tests passing.

### 7. `docs/eval-harness.md`

Refresh after the new modules and CLI contract: add `trajectory-io`, `schema`, `replay`, `compare`, the `dirgha eval` surface from contract #1, and the unified types. Mark anything not yet merged as `status: foundation`; do not invent flags. Read the real files first.

### 8. `CHANGELOG.md` + `README.md`

Update the Unreleased entry with the eval CLI, trajectory persistence and hardening. No version bump, no unmeasured claims. Keep the existing voice.

### 9. `src/eval/__tests__/security-regressions.test.ts` (new)

One consolidated regression file for the Wave 2b security fixes: option-like git commit rejected, escaping archive symlink removed, hardlinked artifact rejected, oversized artifact rejected, acceptance command does not inherit a secret env var, grandchild killed on timeout, and a planted secret never reaches `writeTrajectoriesJsonl` output. Import the real modules; use temp dirs only.

### 10. `src/eval/schema.ts` + `src/eval/__tests__/schema.test.ts`

```ts
export interface JsonSchema { type: string; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema; enum?: unknown[]; description?: string; }
export const EVAL_SUITE_SCHEMA: JsonSchema;
export const EVAL_REPORT_SCHEMA: JsonSchema;
export const TRAJECTORY_SCHEMA: JsonSchema;
export function validateAgainstSchema(value: unknown, schema: JsonSchema): string[];
```

A small dependency-free validator supporting the subset above. Schemas must match the real types and the committed smoke dataset; tests validate the dataset, a good report, a good trajectory, and one rejection per schema.

### 11. `src/eval/replay.ts` + `src/eval/__tests__/replay.test.ts`

```ts
export function replayTrajectory(record: TrajectoryRecord): EvalResult;
export async function replayTrajectories(path: string): Promise<EvalReport>;
```

Derive a result from a finalized trajectory (`ok`, `reason`, summed step durations are unavailable so use `0` and document it, usage from the record) and build a `replay` report. Unfinalized records count as failures with a clear reason. Tests cover pass, fail, unfinalized, mixed files and an empty file.

### 12. `src/eval/compare.ts` + `src/eval/__tests__/compare.test.ts`

```ts
export interface CompareInput { baseline: EvalReport; candidate: EvalReport; baselineCostUsd?: number; candidateCostUsd?: number; policy?: GatePolicy; }
export interface CompareOutcome { diff: ReportDiff; gate: GateDecision; markdown: string; }
export function compareReports(input: CompareInput): CompareOutcome;
```

Compose `diffReports`, `evaluateGate` and `renderSummary` into one call and a Markdown block with improved/regressed/added/removed tables. Tests cover a regression, an improvement, identical reports and missing tasks.
