# Eval harness

`src/eval/` is the measurement layer for agent changes. It loads task suites
from strict JSON manifests, runs them sequentially with token, cost and
wall-clock budgets, records a trajectory per task, verifies the artifacts and
acceptance commands a task produces, diffs two reports task by task, and gates
a candidate run against a baseline with an exact McNemar test. A fingerprint
pins a run to its git state, runtime, model and suite content.

The harness modules do not fetch datasets or open sockets themselves. Model
work happens behind an injected executor; `src/eval/regression.ts` is the
adapter that drives the kernel agent loop, and running a suite against a model
is the only step that spends tokens. The unit tests are deterministic and make
no network calls.

**Status: foundation.** The modules and their offline unit tests are in this
tree, but the `dirgha eval` CLI is not wired yet (see [CLI surface](#cli-surface)).
SWE-Bench Lite and Terminal-Bench expose runner interfaces only, so no
benchmark numbers are claimed.

## Architecture

```
datasets/eval/*.json  (EvalSuite)
        │
        ▼
parseEvalSuite / loadEvalSuite ──► toEvalTasks
        │
        ▼
runEvalSuite(tasks, execute, budget?, signal?)
        │                    │
        │                    └── TaskExecutor: model/tool work (injected)
        ▼
EvalReport + TrajectoryRecord[]
        │
        ├──► renderSummary / renderMarkdown / writeReport
        ├──► diffReports           (baseline vs candidate)
        ├──► evaluateGate          (policy decision)
        │       └── resolveGatePreset
        └──► collectFingerprint    (reproducibility key)
                └── fingerprintKey
```

The runner never talks to a provider. It owns ordering, budget accounting and
report aggregation; the executor owns the actual model and tool work. That
split keeps the runner testable with fake executors and lets
`regression.ts` drive the real agent loop without the runner depending on it.

## Module map

| File | Key exports | Role |
| --- | --- | --- |
| `types.ts` | `EvalTask`, `EvalResult`, `EvalReport` | Shared shapes for a task, its outcome and the aggregate report. |
| `suite.ts` | `EvalTaskSpec`, `EvalSuite`, `EvalSuiteError`, `parseEvalSuite`, `loadEvalSuite`, `toEvalTasks` | Strict suite-manifest parsing and conversion to runtime tasks. |
| `runner.ts` | `TaskExecution`, `TaskExecutor`, `RunEvalOptions`, `RunEvalOutcome`, `runEvalSuite` | Sequential execution, budget enforcement, report aggregation. |
| `budget.ts` | `EvalBudget`, `BudgetExhausted`, `BudgetUsage`, `BudgetState`, `BudgetRemaining`, `BudgetTracker` | Cumulative token, cost and wall-clock caps. |
| `trajectory.ts` | `TrajectoryStepType`, `TrajectoryUsage`, `TrajectoryStep`, `TrajectoryRecord`, `TrajectoryError`, `createTrajectory`, `appendStep`, `addUsage`, `finalizeTrajectory`, `parseTrajectory` | Per-task evidence log and its validator. |
| `verifier.ts` | `ArtifactCheck`, `VerifyResult`, `CommandVerifyResult`, `verifyArtifact`, `verifyCommand` | Non-throwing artifact and acceptance-command checks. |
| `gate.ts` | `GatePolicy`, `GateInput`, `GateDecision`, `evaluateGate` | Baseline-vs-candidate ship decision. |
| `policy-presets.ts` | `GATE_PRESETS`, `resolveGatePreset` | Named `smoke`, `release` and `rsi` gate policies. |
| `stats.ts` | `WilsonInterval`, `wilsonInterval`, `mean`, `percentile`, `PairedCounts`, `pairedComparison` | Confidence interval, summary statistics, exact McNemar. |
| `report-diff.ts` | `TaskDiff`, `ReportDiff`, `diffReports` | Task-by-task report comparison. |
| `reporter.ts` | `ReportExtras`, `renderSummary`, `renderMarkdown`, `writeReport` | Markdown/JSON report output. |
| `fingerprint.ts` | `EvalFingerprint`, `CollectFingerprintInput`, `hashJson`, `collectFingerprint`, `fingerprintKey` | Reproducibility record and stable key. |
| `sandbox.ts` | `Sandbox`, `createSandbox`, `assertInside`, `materializeGitArchive` | Throwaway directories, containment, git-tree materialization. |
| `dataset.ts` | `DatasetManifest`, `DatasetManifestError`, `parseDatasetManifest`, `loadDatasetManifest`, `datasetCachePath`, `verifyDatasetChecksum` | Pinned dataset descriptors and checksum verification. |
| `redact.ts` | `RedactionOptions`, `redactText`, `redactValue` | Secret redaction for text and JSON-ish values. |
| `regression.ts` | `RegressionOptions`, `runRegressionSuite`, `loadTasksFromJson` | Existing adapter that runs the kernel agent loop per task. |
| `swe-bench.ts` | `SweBenchConfig`, `runSweBench` | SWE-Bench Lite runner interface; currently a stub. |
| `terminal-bench.ts` | `TerminalBenchConfig`, `runTerminalBench` | Terminal-Bench runner interface; currently a stub. |
| `index.ts` | re-exports | Barrel. Today it re-exports `types`, `regression`, `reporter`, `swe-bench` and `terminal-bench` only. |
| `__tests__/fixtures.ts` | `FIXED_NOW`, `makeEvalTask`, `makeEvalResult`, `makeEvalReport` | Deterministic factories shared by the eval tests. |

## Suite format

A suite is a JSON document validated by `parseEvalSuite` (or `loadEvalSuite`,
which reads the file and wraps JSON errors in `EvalSuiteError`):

```jsonc
{
  "schemaVersion": 1,
  "name": "regression-smoke",          // non-empty, stable suite name
  "description": "optional summary",
  "tasks": [
    {
      "id": "docs-usage-section",      // non-empty, unique within the suite
      "prompt": "what the agent should do",
      "system": "optional system prompt",
      "tags": ["docs", "artifact"],    // suite-only; dropped by toEvalTasks
      "expectedArtifact": {
        "path": "docs/usage.md",       // relative, must stay inside the task root
        "containsAnyOf": ["## Usage"], // passes if any marker is present
        "excludes": ["TODO"]          // fails if any marker is present
      },
      "acceptCommand": "node scripts/check.mjs", // suite-only; runs in the task root
      "maxTurns": 8,                  // positive integer
      "timeoutMs": 120000             // positive integer, milliseconds
    }
  ]
}
```

Validation rules:

- `schemaVersion` must be exactly `1`; `name` must be a non-empty string;
  `tasks` must be an array (an empty suite is valid).
- Every task needs a non-empty `id` and `prompt`, and ids must be unique across
  the suite.
- `system`, `acceptCommand` and `description` are optional strings; `tags`,
  `containsAnyOf` and `excludes` are optional arrays of strings.
- `maxTurns` and `timeoutMs` are optional positive integers.
- `expectedArtifact.path` must be non-empty and relative, and must not resolve
  outside the suite root (`..` escapes and absolute paths are rejected).
- Unknown fields are dropped, not passed through. Errors name the offending
  path, for example `tasks[2].id`.

`toEvalTasks` converts a suite to `EvalTask[]`. It keeps `system`,
`expectedArtifact`, `maxTurns` and `timeoutMs` and drops the suite-only `tags`
and `acceptCommand` fields, so an executor that needs an acceptance command
must read it from the suite spec itself.

The shipped suite is `datasets/eval/regression-smoke.json` (five offline
tasks); `datasets/eval/README.md` covers the suite catalogue and how to add
another one.

## Task, result and report

```ts
export interface EvalTask {
  id: string;
  prompt: string;
  system?: string;
  expectedArtifact?: { path: string; containsAnyOf?: string[]; excludes?: string[] };
  maxTurns?: number;
  timeoutMs?: number;
}

export interface EvalResult {
  taskId: string;
  ok: boolean;
  reason: string;
  durationMs: number;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
}

export interface EvalReport {
  suite: string;
  model: string;
  runAt: string;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  results: EvalResult[];
}
```

`EvalReport` has no runtime validator: producers (`runEvalSuite`,
`runRegressionSuite`) derive the totals from their results, and consumers
assume that invariant. A report loaded from disk should be checked by its
producer before it is used for a gate decision.

## Trajectory format

A trajectory is the ordered evidence log for one task. `schemaVersion` is `1`:

```json
{
  "schemaVersion": 1,
  "runId": "run-20261215-01",
  "taskId": "docs-usage-section",
  "suite": "regression-smoke",
  "model": "local-default",
  "provider": "ollama",
  "startedAt": "2026-12-15T00:00:00.000Z",
  "endedAt": "2026-12-15T00:01:12.000Z",
  "ok": true,
  "reason": "artifact passed",
  "usage": { "inputTokens": 1200, "outputTokens": 350, "costUsd": 0.0042 },
  "steps": [
    {
      "index": 0,
      "at": "2026-12-15T00:00:00.000Z",
      "type": "message",
      "role": "user",
      "content": "Create docs/usage.md ..."
    },
    {
      "index": 1,
      "at": "2026-12-15T00:00:04.000Z",
      "type": "tool_call",
      "toolName": "write",
      "toolInput": { "path": "docs/usage.md" },
      "ok": true
    },
    {
      "index": 2,
      "at": "2026-12-15T00:00:05.000Z",
      "type": "usage",
      "usage": { "inputTokens": 1200, "outputTokens": 350, "costUsd": 0.0042 }
    }
  ]
}
```

Step `type` is one of `message`, `tool_call`, `tool_result`, `usage` or
`error`; `role` is one of `system`, `user`, `assistant` or `tool` when present.

API:

- `createTrajectory({ runId, taskId, suite, model, provider?, startedAt?,
  fingerprint? })` builds an empty record. `startedAt` defaults to the current
  ISO timestamp.
- `appendStep(record, step)` assigns the next 0-based `index`, defaults `at` to
  the current ISO timestamp, appends the step and returns it.
- `addUsage(record, usage)` adds each delta after clamping it to a finite,
  non-negative number, so a bad sample can never lower a total.
- `finalizeTrajectory(record, { ok, reason, endedAt? })` sets `endedAt`, `ok`
  and `reason` and returns the same record.
- `parseTrajectory(raw)` validates untrusted JSON and throws `TrajectoryError`
  with a path-like message naming the first offending field. It checks the
  schema version, required strings (`runId`, `taskId`, `suite`, `model`,
  `startedAt`), the steps array and each step's shape, the top-level usage
  numbers and the optional fingerprint values. It does not check step index
  continuity or that timestamps parse as dates.

## Runner

`runEvalSuite` executes an `EvalTask[]` through an injected `TaskExecutor`:

```ts
export interface TaskExecution { result: EvalResult; trajectory?: TrajectoryRecord; }
export type TaskExecutor = (task: EvalTask) => Promise<TaskExecution>;

export interface RunEvalOptions {
  suiteName: string;
  model: string;
  tasks: EvalTask[];
  execute: TaskExecutor;
  budget?: EvalBudget;
  onProgress?: (done: number, total: number, result: EvalResult) => void;
  signal?: AbortSignal;
}

export interface RunEvalOutcome {
  report: EvalReport;
  trajectories: TrajectoryRecord[];
  stoppedReason: 'completed' | 'budget' | 'aborted';
}

export async function runEvalSuite(opts: RunEvalOptions): Promise<RunEvalOutcome>;
```

Behaviour:

- Tasks run one at a time in input order, so a run is deterministic and its
  usage is attributable.
- An executor throw or rejection becomes a failed `EvalResult` with
  `reason: 'executor error: <message>'`; the run never rejects because of it.
- The abort signal is checked before each task; when it fires the run stops
  with `stoppedReason: 'aborted'`.
- The budget is checked before each task and after each result, using the
  result's `usage` and `durationMs`; when it is exhausted the run stops with
  `stoppedReason: 'budget'`. A run whose last task exhausts the budget still
  reports `budget`, not `completed`.
- `onProgress(done, total, result)` fires after every completed task.
- `runAt` is one ISO timestamp captured at the start; `durationMs` is the sum
  of the task durations; `total`, `passed` and `failed` are derived from the
  results.
- Trajectories are returned only for executions that produced one.

## Budget model

`EvalBudget` caps four dimensions; every cap is optional:

| Cap | Dimension | `BudgetExhausted` name |
| --- | --- | --- |
| `maxUsd` | cost in US dollars | `usd` |
| `maxInputTokens` | input tokens | `input_tokens` |
| `maxOutputTokens` | output tokens | `output_tokens` |
| `maxWallMs` | wall-clock milliseconds | `wall_time` |

`BudgetTracker` accumulates usage and exposes `state` (`BudgetState` with the
four totals plus the `exhausted` list), `isExhausted`, `remaining()` and the
mutators `addUsage({ inputTokens?, outputTokens?, costUsd? })` and
`addWallMs(ms)`.

Rules:

- Usage is monotonic. Each added value is clamped to a finite non-negative
  number; `NaN`, `Infinity` and negatives contribute 0.
- A cap is exhausted when usage is greater than or equal to it (`>=`), not
  only after crossing it.
- `remaining()` clamps at 0 and omits dimensions that have no cap.
- The exhausted list is in the fixed order `usd`, `input_tokens`,
  `output_tokens`, `wall_time`.
- Invalid caps (negative or non-finite) are treated as uncapped. No budget
  means the tracker is never exhausted.

## Verification

Two non-throwing checks turn a failed task into an `EvalResult` reason instead
of an exception:

- `verifyArtifact(root, { path, containsAnyOf?, excludes? })` resolves the path
  inside `root`, rejects escapes, requires an existing regular file, compares
  the real paths so a symlink cannot point outside the root, and then applies
  the content checks: `containsAnyOf` passes if any marker is present,
  `excludes` fails if any marker is present. It returns
  `{ ok, reason }` for every outcome, including a missing or unreadable file.
- `verifyCommand(root, command, { timeoutMs?, env? })` runs a
  developer-supplied acceptance command through the platform shell with
  `cwd: root`, captures stdout/stderr, and reports `{ ok, reason, exitCode,
  stdout, stderr }`. A non-zero exit is a failed result, not a throw; a timeout
  kills the process and reports exit code `124`. Output is capped at 10 MiB.

`regression.ts` has its own artifact check rather than calling
`verifyArtifact`; see [Limits](#limits).

## Gate policy

`evaluateGate({ baseline, candidate, baselineCostUsd?, candidateCostUsd? },
policy?)` pairs tasks by id across two reports (a task missing from either
side counts as a failure) and returns a `GateDecision`:

```ts
export interface GateDecision {
  pass: boolean;
  reasons: string[];
  liftPp: number;
  pValue?: number;
  regressions: string[];
  improvements: string[];
}
```

`GatePolicy` and its defaults:

| Field | Default | Meaning |
| --- | --- | --- |
| `minTotal` | `10` | Minimum paired tasks (union of ids). |
| `minLiftPp` | `0` | Minimum pass-rate lift in percentage points. |
| `maxRegressionPp` | `0` | Maximum share of paired tasks that regressed, in percentage points. |
| `maxCostIncreasePct` | unset | Maximum cost increase; only checked when set and both costs are finite numbers. |
| `requireSignificance` | `false` | Require the McNemar p-value to be at most `alpha`. |
| `alpha` | `0.05` | Significance threshold. |

`liftPp` is `candidateRate - baselineRate` in percentage points over the paired
tasks. `pValue` is the exact two-sided McNemar p-value from the discordant
pairs (`regressions` vs `improvements`), capped at 1; it is `1` when there are
no discordant pairs. One reason string is appended per failed criterion (too
few tasks, regressions above allowance, lift below minimum, not significant,
cost increase), and `pass` is true only when `reasons` is empty.

Named presets are available through `policy-presets.ts`:

| Preset | Policy |
| --- | --- |
| `smoke` | `maxRegressionPp: 20`, significance not required. |
| `release` | No regressions, `minLiftPp: 2`, significance required at `alpha: 0.05`. |
| `rsi` | No regressions, `minLiftPp: 3`, `maxCostIncreasePct: 10`, significance required at `alpha: 0.01`. |

`resolveGatePreset(name)` returns a fresh copy of a preset, and
`resolveGatePreset(policy)` returns a fresh copy of an explicit policy, so
mutating the result never mutates `GATE_PRESETS`. An unknown preset name throws
at runtime (the type system rejects it, but a cast can still reach it).

## Statistics

`stats.ts` is dependency-free:

- `wilsonInterval(successes, total, z?)` returns `{ rate, low, high }` for a
  binomial proportion. `z` defaults to the two-sided 95% normal quantile
  (`1.959963984540054`); an empty sample returns all zeros; `successes` is
  clamped to `[0, total]` and the bounds stay inside `[0, 1]`.
- `mean(values)` returns 0 for an empty list.
- `percentile(values, p)` sorts a copy, clamps `p` to `[0, 1]`, interpolates
  linearly between neighbours and returns 0 for an empty list. It does not
  mutate the input.
- `pairedComparison(a, b)` returns `{ aOnly, bOnly, both, neither, pValue }`
  over two boolean vectors of the same length (a mismatch throws). `pValue` is
  the exact two-sided McNemar binomial p-value, capped at 1.

`gate.ts` computes its own McNemar p-value rather than importing
`pairedComparison`; see [Limits](#limits).

## Fingerprinting

`EvalFingerprint` records what can change a result without changing the
prompt:

```ts
export interface EvalFingerprint {
  schemaVersion: 1;
  gitSha?: string;
  gitDirty?: boolean;
  nodeVersion: string;
  platform: string;
  arch: string;
  model: string;
  provider?: string;
  harnessRecipe?: string;
  suiteHash: string;
  datasetHash?: string;
  createdAt: string;
}
```

- `hashJson(value)` canonicalises plain objects by sorting keys recursively
  (arrays keep their order), then returns the lowercase sha256 hex of the JSON.
  Non-plain objects are hashed through their own JSON representation.
- `collectFingerprint({ cwd, model, provider?, harnessRecipe?, suite,
  datasetHash?, git? })` fills the runtime fields from `process`, sets
  `suiteHash` to `hashJson(suite)` and `createdAt` to the current timestamp.
  When `git` is not injected it runs `git rev-parse HEAD` and
  `git status --porcelain` with `execFile` (no shell) and leaves the git fields
  undefined on failure, so it also works outside a checkout.
- `fingerprintKey(fp)` hashes the fields that affect reproducibility
  (`gitSha`, `gitDirty`, `model`, `provider`, `harnessRecipe`, `suiteHash`,
  `datasetHash`) joined with `|` and returns the first 16 hex characters.
  `nodeVersion`, `platform`, `arch` and `createdAt` are recorded but are not
  part of the key.

## Sandboxing

`sandbox.ts` provides the filesystem isolation used by eval runs:

- `createSandbox({ parent?, prefix? })` makes a fresh `mkdtemp` directory under
  `parent ?? os.tmpdir()` with the default prefix `dirgha-eval-`. `cleanup()`
  removes it recursively and is idempotent.
- `assertInside(root, target)` resolves both paths and returns the resolved
  target, throwing when the target escapes the root via `..` or an absolute
  path.
- `materializeGitArchive(sourceRepo, commit, dest)` runs
  `git -C <sourceRepo> archive --format=tar <commit>`, writes the archive to a
  temporary file, extracts it into `dest` with `tar -xf`, and removes the
  temporary archive in a `finally` block. It uses `execFile` (no shell), caps
  the archive at 256 MiB and creates `dest` if needed. Git and tar errors
  propagate.

## Redaction

`redactText(text, opts?)` removes secrets before an artifact, trajectory or
report is stored. Default patterns:

| Pattern | Example |
| --- | --- |
| API keys | `sk-...` tokens (OpenAI/Anthropic style). |
| Authorization headers | `Bearer <token>` (the `Bearer` prefix is kept). |
| AWS access key ids | `AKIA` followed by 16 uppercase alphanumerics. |
| PEM private keys | `-----BEGIN ... PRIVATE KEY-----` blocks. |
| Assignments | Values assigned to `*KEY*`, `*TOKEN*`, `*SECRET*` or `*PASSWORD*` names, quoted or bare (the name, separator and surrounding quotes are kept). |

The default replacement is `[REDACTED]`. Passing `opts.patterns` replaces the
defaults entirely; each pattern is applied globally (a `g` flag is added when
missing) with the replacement string. `opts.replacement` changes the
replacement text.

`redactValue(value, opts?)` applies the same text redaction to every string
leaf of arrays and plain objects. It walks up to `maxDepth` (default 8,
non-finite values fall back to 8, negatives clamp to 0): containers at or
beyond the limit become `[DEPTH_LIMIT]`, while numbers, booleans, `null` and
non-plain objects are preserved unchanged. Object keys are not redacted.

## Dataset manifests

A dataset manifest pins a data file by relative path and sha256 digest. The
dataset itself is fetched out of band; this module only parses the descriptor,
resolves its cache path and verifies the bytes on disk.

```json
{
  "schemaVersion": 1,
  "name": "swe-bench-lite",
  "version": "2026-12",
  "license": "MIT",
  "source": "https://example.invalid/provenance",
  "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "path": "swe-bench-lite/tasks.jsonl",
  "tasks": 300
}
```

Validation (`parseDatasetManifest` / `loadDatasetManifest`):

- `schemaVersion` must be `1`; `name`, `version`, `license`, `source`,
  `sha256` and `path` must be non-empty strings.
- `sha256` must be 64 lowercase hex characters.
- `path` must be relative, non-empty and free of `..` segments; both
  separators are normalised, so a Windows-style path is checked on POSIX too.
- `tasks`, when present, must be a positive integer.
- `loadDatasetManifest` wraps read and JSON errors in `DatasetManifestError`.

`datasetCachePath(manifest, cacheRoot)` joins the cache root and the manifest
path under the same safety rule. `verifyDatasetChecksum(path,
expectedSha256)` reads the file, hashes it with sha256 and compares
case-insensitively; it returns a boolean and throws only when the file cannot
be read.

## Adding a dataset

There are two different "datasets" in the harness; pick the one you mean.

**A task suite** (an `EvalSuite`, what `datasets/eval/` holds):

1. Copy an existing suite and give it a stable `name`.
2. Keep task ids unique and prompts self-contained: the agent starts in an
   empty temporary directory.
3. Prefer relative artifact paths and at least one `containsAnyOf` marker.
4. Validate before committing, with a throwaway script that imports
   `parseEvalSuite` (see `datasets/eval/README.md` for the exact command).
5. Add a row to the suite catalogue in `datasets/eval/README.md`.

**A pinned data file** (a `DatasetManifest`):

1. Put the data file under a cache root and compute its sha256.
2. Write the manifest JSON described above next to the suite or in your
   dataset directory, with provenance (`source`, `license`, `version`).
3. Validate it with `parseDatasetManifest` and confirm the bytes with
   `verifyDatasetChecksum(datasetCachePath(manifest, cacheRoot),
   manifest.sha256)`.
4. Pass `datasetHash` to `collectFingerprint` when the dataset affects a run,
   so the fingerprint key changes when the data does.

No network access is needed or performed: download the data yourself, then let
the harness verify the bytes.

## Reporter

`renderSummary(report, extras?)` emits a compact Markdown block:

```
## Summary

- pass rate: 2/3 (66.7%, 95% CI 20.8%-93.9%)
- duration: mean 20.0ms, p50 20.0ms, p95 29.0ms
- total cost: $0.0300
- fingerprint: `0123456789abcdef`
- gate: FAIL
  - too few tasks: 4 < 10
```

The Wilson interval comes from `stats.ts`; mean/p50/p95 are over the task
durations; the cost line appears only when at least one result reports usage
(a zero cost still prints when usage exists); the fingerprint and gate lines
appear only when supplied through `ReportExtras`.

`renderMarkdown(report, extras?)` keeps the original header and per-task
table and appends the summary. `writeReport(path, report)` creates parent
directories and writes Markdown for `.md` paths, pretty JSON otherwise. It
does not take `extras`, so a saved Markdown report cannot include the
fingerprint or gate lines; call `renderMarkdown(report, extras)` and write the
result yourself when you need them in the file.

## Regression adapter

`regression.ts` is the bridge to the kernel:

- `runRegressionSuite(tasks, { model, suiteName?, providers? })` runs each
  task in a fresh temp directory through `runAgentLoop`, with the built-in
  tool registry and a `maxTurns` default of 12. Token usage is collected from
  the event stream; `costUsd` is reported as `0`. A task passes when its
  artifact check passes and the loop did not stop with `error`.
- `loadTasksFromJson(path)` reads a raw `EvalTask[]` JSON file without
  validation. This is not the suite format; use `loadEvalSuite` for suites.

Each report carries the suite name (`regression` by default), the model, an
ISO `runAt` and derived totals.

## Benchmarks

`swe-bench.ts` and `terminal-bench.ts` declare their config interfaces and
return an empty `EvalReport` (zero totals, no results). `SweBenchConfig` has
`datasetPath`, `model`, `suite` (`lite` or `full`) and an optional
`taskFilter`; `TerminalBenchConfig` has `datasetPath`, `model` and an optional
`taskFilter`. The filters and paths are not used yet. **Status: foundation.**
The real harnesses need dataset loading, repo checkout at a commit, patch
application and test execution, and ship in a later sprint.

## CLI surface

**Status: foundation.** There is no `dirgha eval` subcommand in this build:
`src/cli/subcommands/index.ts` has no eval entry. The 2.1.12 integration adds
`src/cli/subcommands/eval.ts` and registers it with the subcommand manifest,
plus package scripts and the remaining barrel exports. No verbs or flags are
defined in this tree yet, so they are deliberately not documented here; until
they land, load and run suites through the modules:

```ts
import { loadEvalSuite, toEvalTasks } from './src/eval/suite.js';
import { runEvalSuite, type TaskExecutor } from './src/eval/runner.js';
import { runRegressionSuite } from './src/eval/regression.js';

declare const myExecutor: TaskExecutor;

const suite = await loadEvalSuite('datasets/eval/regression-smoke.json');
const tasks = toEvalTasks(suite);

// Option A: the kernel adapter.
const report = await runRegressionSuite(tasks, { model: '<model-id>', suiteName: suite.name });

// Option B: your own executor, with a budget and progress.
const outcome = await runEvalSuite({
  suiteName: suite.name,
  model: '<model-id>',
  tasks,
  budget: { maxUsd: 1, maxWallMs: 600_000 },
  execute: myExecutor,
  onProgress: (done, total) => console.error(`${done}/${total}`),
});
```

## Testing

The eval tests are offline, deterministic and live in `src/eval/__tests__/`:

| Test file | Covers |
| --- | --- |
| `suite.test.ts` | Parsing, validation errors, unknown-field dropping, task conversion. |
| `runner.test.ts` | Sequential order, executor errors, budget stop, abort, progress, trajectories, report totals. |
| `trajectory.test.ts` | Creation, step indexing, usage clamping, finalize, validator errors. |
| `budget.test.ts` | Caps, `>=` exhaustion, ordering, remaining, invalid input. |
| `fingerprint.test.ts` | Canonical hashing, injected git state, key stability. |
| `stats.test.ts` | Wilson bounds, mean, percentile interpolation, McNemar. |
| `sandbox.test.ts` | Cleanup, containment, git-archive materialization. |
| `dataset.test.ts` | Manifest validation, cache paths, checksum verification. |
| `verifier.test.ts` | Artifact content checks, escapes, command pass/fail/timeout. |
| `report-diff.test.ts` | Improved/regressed/unchanged/added/removed buckets, duplicates. |
| `gate.test.ts` | Defaults, pairing, lift, McNemar, cost, combined failures. |
| `policy-presets.test.ts` | Preset contents, copy semantics, unknown-name rejection. |
| `redact.test.ts` | Every default pattern, clean strings, depth limits, value walking. |
| `reporter.test.ts` | Summary lines, Markdown compatibility, `.md`/`.json` writing. |
| `fixtures.test.ts` | Fixture determinism and overrides. |

Run the focused set with:

```bash
npx vitest run --config vitest.offline.config.ts src/eval
```

or `npm test` for the full offline suite.

## Limits

- **Two McNemar implementations.** `stats.ts` (`pairedComparison`) and
  `gate.ts` (local `mcnemarExactTwoSided`) compute the same exact test
  separately. A future change must update both or unify them.
- **`regression.ts` duplicates verification.** Its `checkArtifact` re-implements
  the artifact checks instead of calling `verifyArtifact`, and its per-task
  temp directories are not removed. New code should use `verifier.ts` and
  `sandbox.ts`.
- **No CLI and no barrel exports yet.** `index.ts` does not re-export the new
  modules, and the subcommand is not registered.
- **Benchmark runners are stubs.** SWE-Bench Lite and Terminal-Bench return
  empty reports and claim no numbers.
- **`EvalReport` is unvalidated.** Only the producers' derivation keeps totals
  consistent.
- **Redaction is pattern-based.** It covers the listed secret shapes; object
  keys are left alone, and a custom pattern list replaces the defaults.
