# Wave 2 - Integration and Independent Review

- Branch: `feat/2.1.12-evidence-spine`
- Worktree: `/tmp/opencode/dirgha-evidence`
- Wave 1 commit: `3438fca18`
- Wave 2: 7 implementation workers + 5 read-only reviewers.

## Rules (same as Wave 1)

1. Own only your assigned files. Never edit another worker's files.
2. Read `/tmp/opencode/dirgha-evidence/research/evidence-spine/COORDINATION.md` and the Wave 1 modules before writing.
3. Style: ESM, NodeNext, `.js` import extensions, single quotes, semicolons, 2 spaces, strict TypeScript. Apache-2.0 header on new files.
4. Tests: vitest, offline, deterministic, no network, no real model calls.
5. Run only your own test file:
   `cd /tmp/opencode/dirgha-evidence && npx --no-install vitest run <your test path>`
6. Do not run the full suite or `tsc` (other workers are mid-flight). Do not commit or push.
7. No new dependencies.
8. Report: files, test command/result, deviations.

## Implementation contracts

### 1. `src/eval/runner.ts` + `src/eval/__tests__/runner.test.ts` (new)

```ts
import type { EvalBudget } from './budget.js';
import type { TrajectoryRecord } from './trajectory.js';
import type { EvalReport, EvalResult, EvalTask } from './types.js';

export interface TaskExecution { result: EvalResult; trajectory?: TrajectoryRecord; }
export type TaskExecutor = (task: EvalTask) => Promise<TaskExecution>;
export interface RunEvalOptions {
  suiteName: string; model: string; tasks: EvalTask[];
  execute: TaskExecutor; budget?: EvalBudget;
  onProgress?: (done: number, total: number, result: EvalResult) => void;
  signal?: AbortSignal;
}
export interface RunEvalOutcome {
  report: EvalReport; trajectories: TrajectoryRecord[];
  stoppedReason: 'completed' | 'budget' | 'aborted';
}
export async function runEvalSuite(opts: RunEvalOptions): Promise<RunEvalOutcome>;
```

Behavior: tasks run sequentially in input order (deterministic). An executor throw becomes a failed `EvalResult` with `reason: 'executor error: <message>'`, never an unhandled rejection. Budget is checked before each task and after each result using the result's `usage`; when exhausted, stop and report `budget`. `signal` aborts between tasks and reports `aborted`. `durationMs` is the sum of task durations, `runAt` is an ISO timestamp, totals are derived. Test with fake executors: pass, fail, throw, budget stop, abort, ordering, progress callbacks.

### 2. `src/eval/reporter.ts` + `src/eval/__tests__/reporter.test.ts` (existing file, new test)

Keep `renderMarkdown(report)` and `writeReport(path, report)` backward compatible. Add:

```ts
import type { EvalFingerprint } from './fingerprint.js';
import type { GateDecision } from './gate.js';
export interface ReportExtras { fingerprint?: EvalFingerprint; gate?: GateDecision; }
export function renderSummary(report: EvalReport, extras?: ReportExtras): string;
```

`renderSummary` is a compact Markdown block: pass rate with Wilson 95% interval, mean/p50/p95 duration, total cost when usage exists, fingerprint key when supplied, and gate PASS/FAIL with reasons when supplied. Import `wilsonInterval` from `stats.js`. `renderMarkdown` keeps its current table and appends the summary. Tests cover empty report, mixed results, extras present/absent, and file writing for `.md` and `.json`.

### 3. `datasets/eval/regression-smoke.json` + `datasets/eval/README.md` (new)

A valid `EvalSuite` per `src/eval/suite.ts`: 5 tasks covering artifact creation with `containsAnyOf`, `excludes`, an `acceptCommand`, tags, `maxTurns`, and `timeoutMs`. Use a stable suite name and realistic prompts. `datasets/eval/README.md` documents the schema, how to run it, provenance, and that it is offline. Validate the JSON with a small throwaway node/vitest check (do not commit the check) or by importing `parseEvalSuite` in your own scratch test that you delete; report the validation.

### 4. `docs/eval-harness.md` (new)

Document the eval harness as implemented after Wave 1 plus the Wave 2 runner/reporter: architecture, module map, suite format, trajectory format, budget model, gate policy, fingerprinting, sandboxing and redaction, CLI surface planned for 2.1.12, and how to add a dataset. Read the real code first; do not invent APIs. Include a short "status: foundation" note where something is not wired yet.

### 5. `bench/capability-bench.mjs` (new)

Zero-dependency Node script that reads an `EvalReport` JSON and emits a scorecard: pass rate with Wilson 95% interval, p50/p95 duration, total cost (sum of result usage), failed task ids, and a machine-readable JSON output. Usage: `node bench/capability-bench.mjs --report <path> [--out <path>] [--json]`. Include `--self-test` with an inline fixture that asserts the computed numbers; the self-test is the test.

### 6. `src/eval/policy-presets.ts` + `src/eval/__tests__/policy-presets.test.ts` (new)

```ts
import type { GatePolicy } from './gate.js';
export const GATE_PRESETS: { smoke: GatePolicy; release: GatePolicy; rsi: GatePolicy };
export function resolveGatePreset(name: keyof typeof GATE_PRESETS | GatePolicy): GatePolicy;
```

`smoke`: lenient regression allowance, no significance. `release`: no regressions, require significance, alpha 0.05, minimum lift 2pp. `rsi`: stricter, minimum lift 3pp, max cost increase 10%, alpha 0.01. `resolveGatePreset` returns presets by name or a copy of an explicit policy. Tests assert each preset, copy semantics (mutating the result does not mutate the constant), and unknown-name rejection at the type level via a cast.

### 7. `CHANGELOG.md` + `README.md` (existing, one owner)

Add an "Eval harness" section to README (what it is, status foundation, links to `docs/eval-harness.md`) and a CHANGELOG entry under the current unreleased/2.1.12 heading (create one if absent, do not change the package version). Keep the existing voice and length discipline; no benchmark claims that were not measured.

## Review contracts (read-only, write only your report)

Each reviewer writes exactly one Markdown file under `research/evidence-spine/reviews/` and edits no source. Include concrete file:line findings, severity, and a short "must fix before 2.1.12" list.

### 8. `security-wave1.md`

Threat-model the Wave 1 modules: path traversal and symlink escapes in `sandbox.ts`/`verifier.ts`, command injection in `verifyCommand`, tar extraction, secret coverage and false negatives in `redact.ts`, temp-file permissions, and resource exhaustion. Rank findings.

### 9. `api-consistency.md`

Cross-check all 12 Wave 1 modules for interface drift against `COORDINATION.md`: naming, error types, return shapes, validation behavior, and overlaps (e.g. gate's local McNemar vs `stats.ts`). Recommend a minimal unification list.

### 10. `test-gaps.md`

Audit the 12 Wave 1 test files: count behaviors vs branches, list untested edge cases, flaky or environment-dependent tests, and missing negative cases. Recommend the top 10 tests to add.

### 11. `architecture-fit.md`

How the eval spine fits the existing kernel: `src/kernel/agent-loop.ts`, `src/eval` stubs, `src/evidence`, `src/skills`, `bench/`, and the `flywheel-engine` crate. Identify duplication, missing seams, and where the runner should live.

### 12. `self-improvement-spec.md`

Read `crates/flywheel-engine/src/lib.rs`, `crates/native-host/src/main.rs` (flywheel command), and this session's research on public self-improving harness repos (see `research/evidence-spine/COORDINATION.md` and the ecosystem list below). Specify the bounded loop Dirgha should build on top of the eval spine: candidate mutation over the 8 HELIX dimensions, evaluation, signed adoption, regression gate, kill criteria. Include acceptance criteria for 2.1.15 Forge and a list of what must never be mutable by the agent.

Ecosystem reference for reviewers: `canvas-org/meta-agent`, `neosigmaai/auto-harness`, `greyhaven-ai/autocontext`, `proteus-evolve/Proteus`, `e13ven-arch/reharness`, `tigerless-labs/autoharness`, `sentient-agi/EvoSkill`, `AMAP-ML/SkillClaw`, `jennyzzt/dgm`, `MaximeRobeyns/self_improving_coding_agent`, `hexo-ai/sia`, `metaevo-ai/harness-zero`, `JarvisPei/HarnessForge`, `xuyicheng-zju/ReWeave`, `cslsolow/SkillForge`, `Alan-512/ExperienceEngine`, `Diomandeee/karl`, `SourceShift/TraceOtter`.

## Wave 2b (not assigned yet)

Dependent integration after the runner lands: `swe-bench.ts`, `terminal-bench.ts`, `regression.ts`, `eval/index.ts`, `cli/subcommands/eval.ts` + manifest registration, CLI eval tests, `package.json` scripts, and fixes from the reviews.
