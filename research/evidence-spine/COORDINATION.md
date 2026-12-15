# Evidence Spine 2.1.12 - Multi-Worker Coordination

- Base: `50a35edf` (`v2.1.10`, unified stack)
- Branch: `feat/2.1.12-evidence-spine`
- Worktree: `/tmp/opencode/dirgha-evidence`
- Wave 1: 12 independent foundation modules, NEW files only.

## Non-negotiable rules

1. Own only your assigned files. Never edit another worker's files or any existing file.
2. Wave 1 creates new files only. `src/eval/types.ts` is read-only reference.
3. New files carry `// Licensed under the Apache License, Version 2.0.` at the top.
4. Style: ESM, NodeNext, `.js` import extensions, single quotes, semicolons, 2 spaces, strict TypeScript.
5. Tests: vitest at `src/eval/__tests__/<name>.test.ts`. Offline, deterministic, no real model calls, no network.
6. Run only your own test:
   `cd /tmp/opencode/dirgha-evidence && npx --no-install vitest run src/eval/__tests__/<name>.test.ts`
7. Do not run the full suite or `tsc` (other workers' files may be mid-flight). Do not commit or push.
8. No new dependencies. Node built-ins and existing repo modules only.
9. If a contract is ambiguous, implement the narrowest version and note it in your report.
10. Report: files created, test command and result, deviations. Keep it short.

## Wave 1 contracts

### 1. `src/eval/trajectory.ts`

```ts
export type TrajectoryStepType = 'message' | 'tool_call' | 'tool_result' | 'usage' | 'error';
export interface TrajectoryUsage { inputTokens: number; outputTokens: number; costUsd: number; }
export interface TrajectoryStep {
  index: number; at: string; type: TrajectoryStepType;
  role?: 'system' | 'user' | 'assistant' | 'tool';
  content?: string; toolName?: string; toolInput?: unknown; toolOutput?: string;
  ok?: boolean; usage?: TrajectoryUsage;
}
export interface TrajectoryRecord {
  schemaVersion: 1; runId: string; taskId: string; suite: string; model: string; provider?: string;
  startedAt: string; endedAt?: string; ok?: boolean; reason?: string;
  steps: TrajectoryStep[]; usage: TrajectoryUsage;
  fingerprint?: Record<string, string | number | boolean>;
}
export class TrajectoryError extends Error {}
export function createTrajectory(input: {
  runId: string; taskId: string; suite: string; model: string; provider?: string;
  startedAt?: string; fingerprint?: Record<string, string | number | boolean>;
}): TrajectoryRecord;
export function appendStep(record: TrajectoryRecord,
  step: Omit<TrajectoryStep, 'index' | 'at'> & { at?: string }): TrajectoryStep;
export function addUsage(record: TrajectoryRecord, usage: Partial<TrajectoryUsage>): void;
export function finalizeTrajectory(record: TrajectoryRecord,
  outcome: { ok: boolean; reason: string; endedAt?: string }): TrajectoryRecord;
export function parseTrajectory(raw: unknown): TrajectoryRecord;
```

Behavior: step `index` is 0-based and increments; missing `at` uses `new Date().toISOString()`. Usage clamps to non-negative finite numbers. `parseTrajectory` validates `schemaVersion === 1`, required strings, step shape, and throws `TrajectoryError` with a path-like message. `finalizeTrajectory` sets `endedAt`, `ok`, `reason`, returns the same record.

### 2. `src/eval/suite.ts`

```ts
import type { EvalTask } from './types.js';
export interface EvalTaskSpec {
  id: string; prompt: string; system?: string; tags?: string[];
  expectedArtifact?: { path: string; containsAnyOf?: string[]; excludes?: string[] };
  acceptCommand?: string; maxTurns?: number; timeoutMs?: number;
}
export interface EvalSuite { schemaVersion: 1; name: string; description?: string; tasks: EvalTaskSpec[]; }
export class EvalSuiteError extends Error {}
export function parseEvalSuite(raw: unknown): EvalSuite;
export async function loadEvalSuite(path: string): Promise<EvalSuite>;
export function toEvalTasks(suite: EvalSuite): EvalTask[];
```

Validation: unique task ids, non-empty prompt and id, `maxTurns`/`timeoutMs` positive integers when present, artifact path relative and non-empty. Errors name the offending field path. `toEvalTasks` drops suite-only fields (`tags`, `acceptCommand`).

### 3. `src/eval/budget.ts`

```ts
export interface EvalBudget { maxUsd?: number; maxInputTokens?: number; maxOutputTokens?: number; maxWallMs?: number; }
export type BudgetExhausted = 'usd' | 'input_tokens' | 'output_tokens' | 'wall_time';
export interface BudgetUsage { usd: number; inputTokens: number; outputTokens: number; wallMs: number; }
export interface BudgetState extends BudgetUsage { exhausted: BudgetExhausted[]; }
export class BudgetTracker {
  constructor(budget?: EvalBudget);
  addUsage(u: Partial<{ inputTokens: number; outputTokens: number; costUsd: number }>): void;
  addWallMs(ms: number): void;
  get state(): BudgetState;
  get isExhausted(): boolean;
  remaining(): { usd?: number; inputTokens?: number; outputTokens?: number; wallMs?: number };
}
```

Behavior: values are cumulative and non-negative; a cap is exhausted when usage `>=` cap; `remaining()` clamps at 0 and omits uncapped dimensions; exhausted list is stable-ordered (`usd`, `input_tokens`, `output_tokens`, `wall_time`). No budget means never exhausted.

### 4. `src/eval/fingerprint.ts`

```ts
export interface EvalFingerprint {
  schemaVersion: 1; gitSha?: string; gitDirty?: boolean;
  nodeVersion: string; platform: string; arch: string;
  model: string; provider?: string; harnessRecipe?: string;
  suiteHash: string; datasetHash?: string; createdAt: string;
}
export function hashJson(value: unknown): string;
export async function collectFingerprint(input: {
  cwd: string; model: string; provider?: string; harnessRecipe?: string;
  suite: unknown; datasetHash?: string; git?: { sha: string; dirty: boolean };
}): Promise<EvalFingerprint>;
export function fingerprintKey(fp: EvalFingerprint): string;
```

Behavior: `hashJson` uses recursively sorted object keys and `JSON.stringify`, returns lowercase sha256 hex. `collectFingerprint` uses injected git info when supplied; otherwise runs `git rev-parse HEAD` and `git status --porcelain` via `execFile` (no shell) and leaves fields undefined on failure. `suiteHash = hashJson(input.suite)`. `fingerprintKey` is a short stable key from the fields that affect reproducibility (`gitSha`, `gitDirty`, `model`, `provider`, `harnessRecipe`, `suiteHash`, `datasetHash`) joined with `|` and hashed.

### 5. `src/eval/stats.ts`

```ts
export interface WilsonInterval { rate: number; low: number; high: number; }
export function wilsonInterval(successes: number, total: number, z?: number): WilsonInterval;
export function mean(values: number[]): number;
export function percentile(values: number[], p: number): number;
export interface PairedCounts { aOnly: number; bOnly: number; both: number; neither: number; pValue: number; }
export function pairedComparison(a: boolean[], b: boolean[]): PairedCounts;
```

Behavior: `wilsonInterval(0,0)` returns all zeros; clamps successes to `[0,total]`; default `z = 1.959963984540054`. `percentile` uses linear interpolation on sorted values, `p` in `[0,1]`, empty returns `0`. `pairedComparison` throws on length mismatch and computes the exact two-sided McNemar binomial p-value from `aOnly` and `bOnly` (sum of probabilities `<=` observed tail, capped at 1).

### 6. `src/eval/sandbox.ts`

```ts
export interface Sandbox { dir: string; cleanup(): Promise<void>; }
export async function createSandbox(opts?: { parent?: string; prefix?: string }): Promise<Sandbox>;
export function assertInside(root: string, target: string): string;
export async function materializeGitArchive(sourceRepo: string, commit: string, dest: string): Promise<void>;
```

Behavior: sandbox is `mkdtemp` under `parent ?? os.tmpdir()`; `cleanup` is recursive and idempotent. `assertInside` resolves both paths, returns the resolved target, and throws on `..` escape or absolute mismatch. `materializeGitArchive` runs `git -C <sourceRepo> archive --format=tar <commit>` via `execFile`, writes the buffer to a temp tar, extracts with `execFile('tar', ['-xf', tar, '-C', dest])`, and removes the temp tar. Test it with a throwaway git repo: commit a file, commit a second file, materialize the first commit, assert first file exists and second does not.

### 7. `src/eval/dataset.ts`

```ts
export interface DatasetManifest {
  schemaVersion: 1; name: string; version: string; license: string;
  source: string; sha256: string; path: string; tasks?: number;
}
export class DatasetManifestError extends Error {}
export function parseDatasetManifest(raw: unknown): DatasetManifest;
export async function loadDatasetManifest(path: string): Promise<DatasetManifest>;
export function datasetCachePath(manifest: DatasetManifest, cacheRoot: string): string;
export async function verifyDatasetChecksum(path: string, expectedSha256: string): Promise<boolean>;
```

Validation: schema version, non-empty strings, `sha256` 64 lowercase hex, relative safe `path` (no `..`), positive `tasks` when present. `datasetCachePath` joins cache root and manifest path and throws via the same safety rule. Checksum reads the file and compares case-insensitively.

### 8. `src/eval/verifier.ts`

```ts
export interface ArtifactCheck { path: string; containsAnyOf?: string[]; excludes?: string[]; }
export interface VerifyResult { ok: boolean; reason: string; }
export interface CommandVerifyResult extends VerifyResult { exitCode: number; stdout: string; stderr: string; }
export async function verifyArtifact(root: string, check: ArtifactCheck): Promise<VerifyResult>;
export async function verifyCommand(root: string, command: string,
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<CommandVerifyResult>;
```

Behavior: artifact must resolve inside `root`, exist and be a file; `containsAnyOf` passes if any token is present; `excludes` fails if any token is present. Command runs with `shell: true` (developer-supplied acceptance command), `cwd: root`, captures stdout/stderr, kills on timeout with exit code `124`. Never throws for a missing file or non-zero exit; returns a reason.

### 9. `src/eval/report-diff.ts`

```ts
import type { EvalReport } from './types.js';
export interface TaskDiff {
  taskId: string; baseline: 'pass' | 'fail' | 'missing'; candidate: 'pass' | 'fail' | 'missing';
  change: 'improved' | 'regressed' | 'unchanged' | 'added' | 'removed';
}
export interface ReportDiff {
  baselineSuite: string; candidateSuite: string;
  improved: TaskDiff[]; regressed: TaskDiff[]; unchanged: TaskDiff[];
  added: TaskDiff[]; removed: TaskDiff[];
}
export function diffReports(baseline: EvalReport, candidate: EvalReport): ReportDiff;
```

Behavior: match by `taskId`; duplicate ids throw. A fail→pass is improved, pass→fail regressed, same status unchanged, candidate-only added, baseline-only removed.

### 10. `src/eval/__tests__/fixtures.ts`

Deterministic factories for other eval tests. Not a test file itself (no `.test.ts`).

```ts
import type { EvalReport, EvalResult, EvalTask } from '../types.js';
export const FIXED_NOW = '2026-12-15T00:00:00.000Z';
export function makeEvalTask(overrides?: Partial<EvalTask>): EvalTask;
export function makeEvalResult(overrides?: Partial<EvalResult>): EvalResult;
export function makeEvalReport(overrides?: Partial<EvalReport>): EvalReport;
```

Defaults: one task `task-1`, `ok: true`, `reason: 'pass'`, `durationMs: 1`, suite `fixture`, model `fixture-model`, `runAt: FIXED_NOW`, totals derived from results unless overridden. Also write `src/eval/__tests__/fixtures.test.ts` proving determinism and override behavior.

### 11. `src/eval/gate.ts`

```ts
import type { EvalReport } from './types.js';
export interface GatePolicy {
  minTotal?: number; minLiftPp?: number; maxRegressionPp?: number;
  maxCostIncreasePct?: number; requireSignificance?: boolean; alpha?: number;
}
export interface GateInput {
  baseline: EvalReport; candidate: EvalReport;
  baselineCostUsd?: number; candidateCostUsd?: number;
}
export interface GateDecision {
  pass: boolean; reasons: string[]; liftPp: number;
  pValue?: number; regressions: string[]; improvements: string[];
}
export function evaluateGate(input: GateInput, policy?: GatePolicy): GateDecision;
```

Defaults: `minTotal: 10`, `minLiftPp: 0`, `maxRegressionPp: 0`, `requireSignificance: false`, `alpha: 0.05`. Pair by `taskId`, treat missing as fail. `liftPp = candidateRate - baselineRate` in percentage points. `pValue` is exact two-sided McNemar computed locally (do not import `stats.ts` in wave 1). Reasons are appended for every failed criterion: too few tasks, regressions above allowance, lift below minimum, significance, cost increase. `pass` is `reasons.length === 0`.

### 12. `src/eval/redact.ts`

```ts
export interface RedactionOptions { patterns?: RegExp[]; replacement?: string; maxDepth?: number; }
export function redactText(text: string, opts?: RedactionOptions): string;
export function redactValue(value: unknown, opts?: RedactionOptions): unknown;
```

Default patterns cover: `sk-` style API keys, `Bearer <token>`, AWS access key ids (`AKIA...`), PEM private key blocks, and `KEY|TOKEN|SECRET|PASSWORD` assignment values. Default replacement `[REDACTED]`. `redactValue` walks arrays and plain objects up to `maxDepth` (default 8), redacts string leaves, preserves numbers/booleans/null, and returns `'[DEPTH_LIMIT]'` beyond depth. Test every pattern, a clean string that must not change, and deep object redaction.

## Wave 2 (not assigned yet)

Integration, one owner per existing file: `swe-bench.ts`, `terminal-bench.ts`, `regression.ts`, `reporter.ts`, `eval/index.ts`, `cli/subcommands/eval.ts` + `cli/subcommands/index.ts`, datasets, docs, bench capability script, changelog. Wave 3: typecheck, full eval tests, security review, docs review.
