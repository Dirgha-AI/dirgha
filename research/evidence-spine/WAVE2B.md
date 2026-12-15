# Wave 2b - Hardening and Adapters

- Branch: `feat/2.1.12-evidence-spine`
- Worktree: `/tmp/opencode/dirgha-evidence`
- Base: `9cb9968a5` (Wave 2)
- 12 workers, disjoint file ownership. No shared file appears twice.

## Rules

1. Own only your assigned files. Never edit another worker's files.
2. Read `research/evidence-spine/COORDINATION.md`, `WAVE2.md` and the review you are fixing first.
3. Keep every existing public export's name and signature stable unless the contract says otherwise. Other workers import these modules concurrently.
4. Style: ESM, NodeNext, `.js` extensions, single quotes, semicolons, 2 spaces, strict TS. Apache-2.0 header on new files.
5. Offline, deterministic tests. No network, no real model calls.
6. Run only your own test(s):
   `cd /tmp/opencode/dirgha-evidence && npx --no-install vitest run <your test paths>`
7. Do not run the full suite or `tsc`. Do not commit or push.
8. No new dependencies.
9. Report files, tests, and deviations.

## Contracts

### 1. `src/eval/swe-bench.ts` + `src/eval/__tests__/swe-bench.test.ts`

Replace the stub with a real, offline-testable SWE-bench Lite pipeline.

```ts
export interface SweBenchRecord {
  instance_id: string; repo: string; base_commit: string; problem_statement: string;
  patch?: string; test_patch: string; FAIL_TO_PASS: string[] | string; PASS_TO_PASS: string[] | string;
}
export interface SweBenchConfig {
  datasetPath: string; model: string; suite: 'lite' | 'full';
  taskFilter?: (taskId: string) => boolean; execute?: TaskExecutor;
}
export function parseSweBenchRecord(raw: unknown): SweBenchRecord;
export async function loadSweBenchTasks(datasetPath: string, opts?: { taskFilter?: (id: string) => boolean }): Promise<EvalTask[]>;
export async function runSweBench(config: SweBenchConfig): Promise<EvalReport>;
```

Behavior: JSONL loader (blank lines skipped, bad records throw with line number), `FAIL_TO_PASS`/`PASS_TO_PASS` accept JSON-string or array, task ids stay the instance id, prompt includes the problem statement and the repo/commit context. `runSweBench` uses `runEvalSuite` when `execute` is supplied; without it, throw a clear error explaining that an executor is required (never return a silent empty report). Tests use a temp JSONL fixture and a fake executor; no git/network.

### 2. `src/eval/terminal-bench.ts` + `src/eval/__tests__/terminal-bench.test.ts`

Replace the stub with an offline-testable terminal task runner.

```ts
export interface TerminalBenchRecord {
  task_id: string; instruction: string; test_command: string;
  setup_command?: string; timeout_ms?: number; tags?: string[];
}
export interface TerminalBenchConfig {
  datasetPath: string; model: string; taskFilter?: (taskId: string) => boolean;
  execute?: TaskExecutor; sandboxParent?: string;
}
export function parseTerminalBenchRecord(raw: unknown): TerminalBenchRecord;
export async function loadTerminalBenchTasks(datasetPath: string): Promise<EvalTask[]>;
export async function runTerminalBench(config: TerminalBenchConfig): Promise<EvalReport>;
```

Behavior: same JSONL discipline. `runTerminalBench` creates a sandbox per task, runs optional setup, executes the task, then `verifyCommand(sandbox.dir, record.test_command)`, and appends the command verdict to the result reason. Without `execute`, throw the same clear error. Tests use a fake executor and `echo`/`exit` commands only.

### 3. `src/eval/regression.ts` + `src/eval/executors/agent-loop.ts` + tests

Refactor the regression adapter onto `runEvalSuite` and extract the agent-loop executor.

```ts
// src/eval/executors/agent-loop.ts
export interface AgentLoopExecutorOptions {
  model: string; cwd?: string; providers?: ProviderRegistry;
  maxTurns?: number; system?: string;
}
export function createAgentLoopExecutor(opts: AgentLoopExecutorOptions): TaskExecutor;
```

The executor creates the tool registry/executor, event stream, runs `runAgentLoop`, records token usage, and builds a `TrajectoryRecord` from message/tool/usage events. `runRegressionSuite(tasks, opts)` keeps its exact current signature and return type, delegates to `runEvalSuite`, and uses the executor by default. Move `checkArtifact` to use `verifyArtifact` from `verifier.js` (it currently duplicates containment and token checks). Tests: executor unit test with a fake provider registry, and regression test with a stubbed executor path (no real model).

### 4. `src/eval/sandbox.ts` + test

Fix SEC-03, SEC-06, SEC-08, SEC-12, SEC-17. Keep the public API. Specifically: validate `commit` as a full hex object id (`/^[0-9a-f]{40}([0-9a-f]{24})?$/i`) before invoking git and pass it after `--end-of-options` when supported (fallback: a `--` separator is not enough for a rev; validation is the primary defense); realpath-check `assertInside` against the nearest existing ancestor; after tar extraction, walk `dest`, reject or remove symlinks whose realpath escapes `dest`; create `dest` with `0o700`; make cleanup exception-safe. Add tests for an option-like commit, a symlink escape in a git archive, and a cleanup after a failed extraction.

### 5. `src/eval/verifier.ts` + test

Fix SEC-02, SEC-07, SEC-09, SEC-10. Keep the public API. Specifically: default `env` to a minimal environment (`PATH`, `HOME`, `TMPDIR`, plus `opts.env` override) instead of `process.env`; use `lstat` and reject non-regular files and files with `nlink > 1`; cap artifact reads (default 10 MiB, exported `MAX_ARTIFACT_BYTES`) and check via `realpath` after open where practical; run the acceptance command in its own process group and kill the whole group on timeout so grandchildren die. Add tests for env isolation, a hardlinked artifact, an oversized artifact, and a grandchild that would survive the old timeout.

### 6. `src/eval/redact.ts` + `src/eval/trajectory-io.ts` + tests

Fix SEC-01, SEC-04, SEC-05, SEC-13, SEC-16 and add the persistence boundary.

```ts
// src/eval/trajectory-io.ts
export async function writeTrajectoriesJsonl(path: string, records: TrajectoryRecord[], opts?: RedactionOptions): Promise<void>;
export async function readTrajectoriesJsonl(path: string): Promise<TrajectoryRecord[]>;
```

Every written record passes through `redactValue` first (SEC-01). `readTrajectoriesJsonl` validates each line with `parseTrajectory`. Harden redaction: add GitHub/GitLab/Slack/Google/Stripe/HF token shapes, JWTs, Basic auth, URL credentials, truncated PEM; redact `Error` messages and `Buffer` leaves in `redactValue` (SEC-05); replace the quadratic PEM regex with a bounded line-based scan (SEC-13); skip `__proto__`/`constructor`/`prototype` keys (SEC-16). Tests: one per new pattern, a persistence test proving a planted secret never hits disk, and deep-object coverage.

### 7. `src/eval/gate.ts` + `src/eval/stats.ts` + tests

Unify McNemar. `gate.ts` must import `pairedComparison` from `stats.js` instead of its local pmf (delete the local copy). Fix the underflow at large discordant counts in `stats.ts` (the existing log-space accumulation must return p=1 for 600 vs 600, not 0). Add a cross-check test at 1/1, 10/10, 600/600 and an asymmetric large case comparing gate and stats. Also unify duplicate task id policy: gate throws on duplicates within one report, matching `report-diff.ts`. Keep all existing exports.

### 8. `src/eval/__tests__/fingerprint.test.ts`

Cover the real-git path (test-gaps finding 2): create a temp git repo, assert sha is captured, `gitDirty` false on a clean tree and true after an edit, and that `fingerprintKey` changes with the dirty flag. You own only this test file; if it exposes a source bug, report it instead of editing `fingerprint.ts`.

### 9. `src/eval/__tests__/dataset.test.ts`

Add the missing negatives (test-gaps finding 3): backslash traversal (`..\\secrets.jsonl`), absolute Windows path, missing-file checksum rejection shape, and a manifest whose `path` normalizes outside the cache root. You own only this test file; report source bugs instead of editing `dataset.ts`.

### 10. `src/eval/index.ts`

Export every public module: types, runner, reporter, budget, trajectory, trajectory-io (if present when you run; otherwise omit and report), fingerprint, suite, dataset, verifier, sandbox, stats, gate, policy-presets, report-diff, redact, regression, swe-bench, terminal-bench. No test file; verify with a one-off `node --experimental-strip-types` import of `src/eval/index.ts` that prints the export count, then report the count. Do not edit other files.

### 11. `src/eval/runner.ts` + test

Add optional per-task timeout without breaking the existing API:

```ts
export interface RunEvalOptions { /* existing fields */ taskTimeoutMs?: number; }
```

A task exceeding it resolves to a failed `EvalResult` with `reason: 'task timeout after <n>ms'`; the executor promise is not cancelled (document that), but the suite continues. Test with a fake executor that resolves late and one that rejects after the timeout.

### 12. `src/eval/reporter.ts` + test

Make `writeReport` accept optional extras without breaking the old two-argument call:

```ts
export async function writeReport(path: string, report: EvalReport, extras?: ReportExtras): Promise<void>;
```

Markdown output appends `renderSummary(report, extras)`; JSON output writes `{ report, extras }` only when extras is supplied, otherwise the exact old `EvalReport` shape. Update the reporter test with both shapes and a no-extras backward-compatibility assertion.
