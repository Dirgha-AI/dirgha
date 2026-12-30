# Eval harness

<!-- evidence: src/cli/subcommands/__tests__/eval.test.ts -->

`src/eval/` is the measurement layer for agent changes. It loads task suites
from strict JSON manifests, runs them sequentially with token, cost and
wall-clock budgets, records a trajectory per task, persists trajectories as
redacted JSON Lines, verifies the artifacts and acceptance commands a task
produces, diffs two reports task by task, gates a candidate run against a
baseline with an exact McNemar test, and replays a stored trajectory file back
into a report. A fingerprint pins a run to its git state, runtime, model and
suite content.

The harness modules do not fetch datasets or open sockets themselves. Model
work happens behind an injected executor; `src/eval/regression.ts` is the
adapter that drives the kernel agent loop, and running a suite against a model
is the only step that spends tokens. The unit tests are deterministic and make
no network calls.

**Status: benchmark runner wired to the CLI.** The harness modules, the
`dirgha eval` subcommand and their offline unit tests are in this tree.
SWE-Bench Lite/Verified and Terminal-Bench expose offline dataset loaders and
runners behind an injected executor, and `dirgha eval bench` wires them to the
agent loop: it validates the dataset, runs the tasks and writes a report with
the dataset digest, pass@1, cost, tokens and fingerprint. The repository
itself claims no benchmark numbers; a report is the output of one local run
against a dataset you supply.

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
        ├──► writeTrajectoriesJsonl / readTrajectoriesJsonl   (redacted JSONL)
        │       └──► replayTrajectories ──► replay report
        ├──► diffReports ──► compareReports ──► evaluateGate
        │                                      └── resolveGatePreset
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
| `types.ts` | `EvalUsage`, `ArtifactCheck`, `EvalTask`, `EvalResult`, `EvalReport` | Shared shapes for usage, artifact checks, a task, its outcome and the aggregate report. Documents the duplicate-task-id policy. |
| `suite.ts` | `EvalTaskSpec`, `EvalSuite`, `EvalSuiteError`, `parseEvalSuite`, `loadEvalSuite`, `toEvalTasks` | Strict suite-manifest parsing and conversion to runtime tasks. |
| `runner.ts` | `TaskExecution`, `TaskExecutor`, `RunEvalOptions`, `RunEvalOutcome`, `runEvalSuite` | Sequential execution, budget enforcement, report aggregation. |
| `budget.ts` | `EvalBudget`, `BudgetExhausted`, `BudgetUsage`, `BudgetState`, `BudgetRemaining`, `BudgetTracker`, `toBudgetUsage` | Cumulative token, cost and wall-clock caps. |
| `trajectory.ts` | `TrajectoryStepType`, `TrajectoryUsage`, `TrajectoryStep`, `TrajectoryRecord`, `TrajectoryError`, `createTrajectory`, `appendStep`, `addUsage`, `finalizeTrajectory`, `parseTrajectory` | Per-task evidence log and its validator. |
| `trajectory-io.ts` | `writeTrajectoriesJsonl`, `readTrajectoriesJsonl` | Redacted JSON Lines persistence for trajectory records. |
| `schema.ts` | `JsonSchema`, `EVAL_SUITE_SCHEMA`, `EVAL_REPORT_SCHEMA`, `TRAJECTORY_SCHEMA`, `validateAgainstSchema` | Dependency-free JSON Schema subset and the eval suite/report/trajectory schemas. |
| `replay.ts` | `UNFINALIZED_REASON`, `replayTrajectory`, `replayTrajectories` | Rebuild a report from stored trajectories without a model. |
| `run-fixture.ts` | `RunTraceFixture`, `ReplayDriftError`, `ReplayFixtureError`, `recordRunFixture`, `replayRunFixture`, `loadRunFixture`, `saveRunFixture` | Record provider/tool traces and replay them through the loop with an injected clock/RNG; named drift errors. See `docs/REPLAY-EVALS-MEMORY.md`. |
| `fixture-suite.ts` | `FixtureEvalOptions`, `FixtureEvalOutcome`, `runFixtureEvalSuite` | Offline eval gate over recorded run-trace fixtures with deterministic JSON report and optional gate policy. |
| `compare.ts` | `CompareInput`, `CompareOutcome`, `compareReports` | Diff, gate decision and Markdown comparison in one call. |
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
| `regression.ts` | `RegressionOptions`, `runRegressionSuite`, `loadTasksFromJson` | Existing adapter that runs the kernel agent loop per task in a sandbox and verifies the artifact. |
| `executors/agent-loop.ts` | `AgentLoopExecutorOptions`, `createAgentLoopExecutor` | `TaskExecutor` adapter that drives the kernel agent loop and records a trajectory. |
| `swe-bench.ts` | `SweBenchRecord`, `SweBenchConfig`, `parseSweBenchRecord`, `loadSweBenchRecords`, `loadSweBenchTasks`, `runSweBench` | Offline JSONL loader and runner; the executor owns checkout, patch and test execution. |
| `terminal-bench.ts` | `TerminalBenchRecord`, `TerminalBenchConfig`, `parseTerminalBenchRecord`, `loadTerminalBenchTasks`, `runTerminalBench` | Sandboxed JSONL runner with setup/test commands. |
| `executors/swe-bench.ts` | `SweBenchExecutorOptions`, `createSweBenchExecutor`, `renderTestCommand`, `resolveRepoSource`, `shellQuote`, `DEFAULT_SWE_BENCH_TEST_COMMAND` | SWE-bench harness executor: clone at `base_commit`, agent in the checkout, apply `test_patch`, run the test command. |
| `bench.ts` | `BENCH_SUITES`, `BenchSuiteId`, `parseBenchSuite`, `digestDataset`, `benchHonestyNotes`, `planBench`, `runBench`, `renderBenchSummary`, `BenchReport`, `BenchPlan` | Benchmark runner: dataset digest, pass@1, cost, tokens, fingerprint and honesty notes around an `EvalReport`. |
| `index.ts` | re-exports | Barrel; re-exports every top-level eval module. |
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
      "tags": ["docs", "artifact"],    // labels; passed through to EvalTask
      "expectedArtifact": {
        "path": "docs/usage.md",       // relative, must stay inside the task root
        "containsAnyOf": ["## Usage"], // passes if any marker is present
        "excludes": ["TODO"]          // fails if any marker is present
      },
      "acceptCommand": "node scripts/check.mjs", // runs in the task root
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
`expectedArtifact`, `acceptCommand`, `tags`, `maxTurns` and `timeoutMs`, so an
executor or a filter can act on every field the suite author wrote.

The shipped suite is `datasets/eval/regression-smoke.json` (five offline
tasks); `datasets/eval/README.md` covers the suite catalogue and how to add
another one.

## Task, result and report

```ts
export interface EvalUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface ArtifactCheck {
  path: string;
  containsAnyOf?: string[];
  excludes?: string[];
  maxBytes?: number;
}

export interface EvalTask {
  id: string;
  prompt: string;
  system?: string;
  expectedArtifact?: ArtifactCheck;
  acceptCommand?: string;
  tags?: string[];
  maxTurns?: number;
  timeoutMs?: number;
}

export interface EvalResult {
  taskId: string;
  ok: boolean;
  reason: string;
  durationMs: number;
  usage?: EvalUsage;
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

`EvalUsage` is the one usage shape: `TrajectoryUsage` is an alias for it, and
the budget reuses its token fields under the historical `usd` name (`toBudgetUsage`
in `budget.ts`). `ArtifactCheck` is the one artifact-check shape: it is used by
`EvalTask.expectedArtifact`, the suite parser and `verifyArtifact`, and
`verifier.ts` re-exports it for compatibility.

`EvalReport` has no runtime validator in the producers: `runEvalSuite` and
`runRegressionSuite` derive the totals from their results, and consumers
assume that invariant. A report loaded from disk should be checked at the
boundary (`validateAgainstSchema(report, EVAL_REPORT_SCHEMA)` from `schema.ts`)
before it is used for a gate decision.

Duplicate task ids are malformed, never "last one wins". `parseEvalSuite`
throws `EvalSuiteError` at the second occurrence, and `diffReports`,
`evaluateGate` and `compareReports` throw
`duplicate task id in <baseline|candidate> report: <id>`. New consumers should
index results by id with the same throw-on-duplicate policy.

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

## Trajectory persistence

`trajectory-io.ts` is the sanctioned disk boundary for trajectory records:

- `writeTrajectoriesJsonl(path, records, opts?)` redacts every record with
  `redactValue` before serializing it, writes JSON Lines (one record per line,
  trailing newline), overwrites the file and creates parent directories. An
  empty record list writes an empty file. A secret that reached a tool output,
  an error message or a nested tool input therefore never lands in the
  artifact.
- `readTrajectoriesJsonl(path)` treats the file as untrusted: it skips blank
  lines and validates every line with `parseTrajectory`. Invalid JSON or an
  invalid trajectory throws `TrajectoryError` naming the 1-based line.

## Schema validation

`schema.ts` gives the eval artifacts machine-readable schemas and a tiny
validator:

```ts
export interface JsonSchema {
  type: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
}

export const EVAL_SUITE_SCHEMA: JsonSchema;
export const EVAL_REPORT_SCHEMA: JsonSchema;
export const TRAJECTORY_SCHEMA: JsonSchema;

export function validateAgainstSchema(value: unknown, schema: JsonSchema): string[];
```

The validator supports only the subset these schemas use: `type` (`object`,
`array`, `string`, `number`, `integer`, `boolean`, `null`), `properties`,
`required`, `items`, `enum` and the annotation-only `description`. It is
dependency-free, collects every violation instead of stopping at the first,
and returns `<json path>: expected <thing>` messages rooted at `$` (for
example `$.tasks[2].id`); `[]` means valid. The three schemas mirror the real
`EvalSuite`, `EvalReport` and `TrajectoryRecord` types (and the committed
`regression-smoke` dataset), so a dataset or stored artifact can be checked
before it is parsed.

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
  taskTimeoutMs?: number;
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
- `taskTimeoutMs`, when it is a finite positive number, bounds each task: a
  task that runs longer becomes a failed result with
  `reason: 'task timeout after <n>ms'` and the suite continues. The executor
  promise is not cancelled, so its eventual result, usage and trajectory are
  discarded.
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
`addWallMs(ms)`. `toBudgetUsage(usage, wallMs?)` adapts the shared `EvalUsage`
shape (`costUsd`) to `BudgetUsage` (`usd`, plus `wallMs`).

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

- `verifyArtifact(root, { path, containsAnyOf?, excludes?, maxBytes? })`
  resolves the path inside `root`, rejects escapes, requires an existing
  single-linked regular file, compares the real paths so a symlink cannot
  point outside the root, and then applies the content checks: `containsAnyOf`
  passes if any marker is present, `excludes` fails if any marker is present.
  The read is capped (`maxBytes`, default 10 MiB). It returns `{ ok, reason }`
  for every outcome, including a missing or unreadable file.
- `verifyCommand(root, command, { timeoutMs?, env? })` runs a
  developer-supplied acceptance command through the platform shell with
  `cwd: root` and a minimal environment (`PATH`, `HOME`, `TMPDIR` plus explicit
  overrides), captures stdout/stderr, and reports `{ ok, reason, exitCode,
  stdout, stderr }`. A non-zero exit is a failed result, not a throw; a timeout
  kills the process group and reports exit code `124`. Output is capped at
  10 MiB.

`regression.ts` uses `verifyArtifact` for its artifact check.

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
| `smoke` | `minTotal: 5` (the committed smoke suite size), `maxRegressionPp: 20`, significance not required. |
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

`gate.ts` imports `pairedComparison` for its McNemar p-value, so `stats.ts`
is the single implementation.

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
- `materializeGitArchive(sourceRepo, commit, dest)` requires `commit` to be
  a full hex object id (an option-like revision is rejected), runs
  `git -C <sourceRepo> archive --format=tar --end-of-options <commit>`
  (falling back to `--` on git older than 2.24), writes the archive to a
  temporary file, extracts it into `dest` (created `0700`) with `tar -xf`, and
  removes the temporary archive in a `finally` block. It uses `execFile` (no
  shell) and caps the archive at 256 MiB. After extraction it resolves every
  symlink, removes those that point outside `dest` and throws naming them.
  Git and tar errors propagate.

## Redaction

`redactText(text, opts?)` removes secrets before an artifact, trajectory or
report is stored. Default patterns:

| Pattern | Example |
| --- | --- |
| Provider API keys | `sk-...` (OpenAI/Anthropic style), `AIza...` (Google), `[rs]k_live_...` / `rk_test_...` (Stripe), `hf_...` (Hugging Face). |
| VCS and chat tokens | GitHub (`ghp_...`, `github_pat_...`), GitLab (`glpat-...`), Slack (`xox[baprs]-...`). |
| JWTs | `eyJ...` three-segment base64url tokens. |
| Authorization headers | `Bearer <token>` and `Basic <base64>` (the scheme is kept). |
| URL credentials | `scheme://user:password@host` (the scheme and `@` are kept). |
| Cookie headers | `Cookie:` and `Set-Cookie:` values, including quoted JSON fields (the header name is kept). |
| AWS access key ids | `AKIA` followed by 16 uppercase alphanumerics. |
| PEM private keys | `-----BEGIN ... PRIVATE KEY-----` blocks; an unterminated block redacts to the end of the text. |
| Assignments | Values assigned to names whose `_`/`-`/camelCase segments include `KEY`, `TOKEN`, `SECRET` or `PASSWORD`, quoted or bare (the name, separator and surrounding quotes are kept). Whole segments only, so `monkey: banana` is left alone. |

The default replacement is `[REDACTED]`. Passing `opts.patterns` replaces the
defaults entirely; each pattern is applied globally (a `g` flag is added when
missing) with the replacement string. `opts.replacement` changes the
replacement text.

`redactValue(value, opts?)` applies the same text redaction to every string
leaf of arrays and plain objects. It walks up to `maxDepth` (default 8,
non-finite values fall back to 8, negatives clamp to 0): containers at or
beyond the limit become `[DEPTH_LIMIT]`. Numbers, booleans, `null` and `Date`
values are preserved unchanged; an `Error` becomes `{ name, message, stack?,
cause?, errors?, ... }` with every string redacted; `Buffer`/`TypedArray`
bytes are decoded and redacted; a `Map` becomes an array of `[key, value]`
pairs and a `Set` an array. `__proto__`, `constructor` and `prototype` keys are
dropped rather than copied. Object keys are not redacted.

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
case-insensitively; it returns a boolean and throws `DatasetManifestError`
when the file cannot be read.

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
table and appends the summary. `writeReport(path, report, extras?)` creates
parent directories and writes Markdown for `.md` paths, pretty JSON otherwise.
Markdown paths get the full document with the extras; JSON paths keep the exact
`EvalReport` shape for the two-argument call and wrap into `{ report, extras }`
only when extras are supplied.

## Replay

`replay.ts` rebuilds a report from stored trajectories without a model or a
tool:

```ts
export const UNFINALIZED_REASON = 'unfinalized trajectory: missing final outcome';
export function replayTrajectory(record: TrajectoryRecord): EvalResult;
export async function replayTrajectories(path: string): Promise<EvalReport>;
```

- `replayTrajectory(record)` keeps a finalized record's verdict (`ok` and
  `reason`, falling back to `pass`/`fail` when the reason is empty). An
  unfinalized record (no `ok`) counts as a failure with
  `UNFINALIZED_REASON`, so a truncated run can never look like a pass.
  `usage` is copied from the record and `durationMs` is `0`: steps carry
  timestamps but no per-step durations, and wall-clock deltas would make a
  replay nondeterministic.
- `replayTrajectories(path)` reads the file through
  `readTrajectoriesJsonl` (so every line is validated), keeps file order, and
  builds an `EvalReport` with `suite: 'replay'` and derived totals. `model`
  lists the distinct models in file order (`unknown` for an empty file), and
  `runAt` is the latest recorded timestamp, or the Unix epoch for an empty
  file, so replaying the same file twice yields the same report.

## Compare

`compareReports(input)` composes the diff, the gate and the summary into one
call:

```ts
export interface CompareInput {
  baseline: EvalReport;
  candidate: EvalReport;
  baselineCostUsd?: number;
  candidateCostUsd?: number;
  policy?: GatePolicy;
}

export interface CompareOutcome {
  diff: ReportDiff;
  gate: GateDecision;
  markdown: string;
}

export function compareReports(input: CompareInput): CompareOutcome;
```

It runs `diffReports`, then `evaluateGate` (passing the optional costs and
policy), then `renderSummary` over the candidate report with the gate decision.
The Markdown block starts with
`# Eval comparison: <baseline suite> -> <candidate suite>` and carries one
table per non-unchanged bucket (Improved, Regressed, Added, Removed); unchanged
tasks are omitted because the summary already carries the pass rate. Duplicate
task ids within one report throw, matching `diffReports` and `evaluateGate`.

## Regression adapter

`regression.ts` is the bridge to the kernel:

- `runRegressionSuite(tasks, { model, suiteName?, providers? })` runs each
  task in a fresh sandbox (see `sandbox.ts`) through the agent-loop executor,
  with the built-in tool registry and a `maxTurns` default of 12. Token usage
  is collected from the event stream; `costUsd` is reported as `0`. A task
  passes when its artifact check (the shared `verifyArtifact`) passes and the
  loop did not stop with `error`. The sandbox is removed in a `finally` block.
- `loadTasksFromJson(path)` reads a raw `EvalTask[]` JSON file without
  validation. This is not the suite format; use `loadEvalSuite` for suites.

Each report carries the suite name (`regression` by default), the model, an
ISO `runAt` and derived totals.

## Benchmarks

`swe-bench.ts` and `terminal-bench.ts` are offline dataset loaders and
runners behind an injected executor. `SweBenchConfig` has `datasetPath`,
`model`, `suite` (`lite` or `full`), an optional `taskFilter` and an optional
`execute` (a `TaskExecutor`, required at runtime); `TerminalBenchConfig` has
`datasetPath`, `model`, an optional `taskFilter`, an optional `execute`
(required at runtime) and an optional `sandboxParent`.

`loadSweBenchRecords` / `loadSweBenchTasks` read SWE-bench JSONL,
normalize `FAIL_TO_PASS` and `PASS_TO_PASS` to arrays, drop unknown fields
and apply the id filter; `runSweBench` runs the loaded tasks through
`runEvalSuite` (`suite` is `lite`, `verified` or `full`). Repository
checkout, patch application and test execution are delegated to the injected
executor; `createSweBenchExecutor` is that executor for a real run: it clones
the record's repository at `base_commit` (from `repoCache` or `repoBase`,
default `https://github.com`), runs the agent loop inside the checkout,
captures the agent's diff, applies the record's `test_patch` and runs the test
command over `FAIL_TO_PASS` and `PASS_TO_PASS`. The default test command is
`python3 -m pytest -q {tests}`; `{tests}` is replaced with the shell-quoted
test ids, and a template without `{tests}` runs verbatim.
`loadTerminalBenchTasks` reads terminal-bench JSONL; `runTerminalBench` gives
each task a sandbox, runs its setup command, hands the task to the executor
with `{ cwd: sandbox.dir }`, runs the test command in the same sandbox and
removes the sandbox in `finally`. Both runners throw when `execute` is
missing instead of returning an empty report.

`runBench` wraps either track: it hashes the dataset (sha256, bytes, task
count), applies `limit`, runs the track and returns a `BenchReport` — the
`EvalReport` plus `bench`: dataset digest, `passAt1` (passed / total, one
attempt per task), `costUsd` and token totals summed from result usage, the
fingerprint and its 16-hex key, and the honesty notes. `planBench` is the dry
run: it validates the dataset and lists the selected task ids without creating
a sandbox, importing the agent-loop executor or calling a model. No benchmark
numbers are claimed: no benchmark dataset ships in `datasets/`.

## CLI surface

`dirgha eval` is registered in the subcommand manifest and has five commands:

```
dirgha eval run <suite.json> [--model M] [--out report.json] [--trajectories dir] [--budget-usd N] [--gate smoke|release|rsi]
dirgha eval gate <baseline-report.json> <candidate-report.json> [--preset smoke|release|rsi]
dirgha eval report <report.json> [--json]
dirgha eval replay <trajectories.jsonl> [--json]
dirgha eval bench --suite <swe-bench-lite|swe-bench-verified|terminal-bench> --dataset <tasks.jsonl> [--model M] [--limit N] [--out report.json] [--budget-usd N] [--sandbox-parent dir] [--task-timeout-ms N] [--test-command CMD] [--repo-cache dir] [--dry-run] [--json]
```

- `run` loads the suite with `loadEvalSuite`, converts it with `toEvalTasks`
  and executes it with `runEvalSuite` through the agent-loop executor, which
  is imported lazily (the only heavy dependency in the module). `--model` (or
  `-m`) sets the model; when omitted it comes from the CLI config.
  `--budget-usd` sets `maxUsd`. Progress goes to stderr. Without `--out` the
  Markdown report is printed to stdout; with `--out` it is written there
  (`.json` or `.md`, via `writeReport`). `--trajectories <dir>` writes
  `<dir>/trajectories.jsonl` with `writeTrajectoriesJsonl`. `--gate` evaluates
  the preset against an empty baseline (a run has no baseline input), embeds
  the decision in the report extras and exits non-zero when it fails.
- `gate` loads both reports (accepting the bare `EvalReport` or the
  `{ report, extras }` wrapper), sums each report's result costs, evaluates
  the policy (`--preset`, or the default policy) and prints the decision; it
  exits non-zero when the gate fails.
- `report` renders a stored report as Markdown, or prints its JSON with
  `--json`.
- `replay` reads a trajectories JSONL file with `readTrajectoriesJsonl` and
  prints a summary, or the report JSON with `--json`.
- `bench` runs a benchmark dataset: `--suite` picks the track, `--dataset`
  is the JSONL file, `--limit` keeps the first n tasks, `--model` (or `-m`)
  defaults to the CLI config model, `--budget-usd` caps spend,
  `--task-timeout-ms` is the per-task wall-clock limit and
  `--sandbox-parent` places the sandboxes of both tracks. `--dry-run`
  validates the dataset (duplicate task ids are rejected), hashes it and
  prints the plan (JSON with `--json`, written to `--out` when given) without
  importing the agent-loop executor or starting a task; the plan names the
  executor the run would use (`agent-loop` for Terminal-Bench,
  `swe-bench-harness` for SWE-bench). A real run imports the agent-loop
  executor lazily, runs the track through `runBench` and prints the summary
  (or the report JSON with `--json`, redacted); `--out` writes the
  `BenchReport` JSON. Terminal-Bench tasks run the agent loop inside the task
  sandbox (`{ cwd: sandbox.dir }`); SWE-bench tasks use
  `createSweBenchExecutor` with `--test-command` and `--repo-cache`. The
  report records `stoppedReason` (`completed`, `budget` or `aborted`) and adds
  an honesty note when the run stopped before the whole dataset. Progress goes
  to stderr; a run where every task failed exits `1`.

`gate`, `report`, `replay` and `bench --dry-run` do not import the kernel,
providers or tools. A usage error exits `2`; a runtime error or a failed gate
exits `1`.

The package scripts wrap the same surface: `npm run eval`, `npm run eval:smoke`
(the smoke suite with `--gate smoke`), `npm run eval:gate` and
`npm run bench:capability`.

The same operations from code:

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
| `runner.test.ts` | Sequential order, executor errors, budget stop, abort, progress, task timeout, trajectories, report totals. |
| `trajectory.test.ts` | Creation, step indexing, usage clamping, finalize, validator errors. |
| `trajectory-io.test.ts` | Redacted JSONL writing, blank lines, invalid line errors. |
| `replay.test.ts` | Pass, fail, unfinalized, mixed files and an empty file. |
| `compare.test.ts` | A regression, an improvement, identical reports and missing tasks. |
| `schema.test.ts` | The smoke dataset, a good report and trajectory, one rejection per schema. |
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
| `agent-loop-executor.test.ts` | Scripted provider, event recording, trajectory finalization. |
| `regression.test.ts` | Sandbox per task, shared verifier, cleanup. |
| `swe-bench.test.ts`, `terminal-bench.test.ts` | Record parsing, JSONL loading, filters, executor-required rejection, sandboxed execution and empty-dataset behaviour. |
| `bench.test.ts` | Suite parsing, dataset digest, dry-run plan, limit, SWE-bench and Terminal-Bench runs, pass@1/cost/tokens/fingerprint, summary rendering. |
| `swe-bench-executor.test.ts` | Clone at `base_commit`, agent in the checkout, `test_patch` application, test-command verdict, invalid commit, missing record, failed clone, sandbox cleanup. |
| `security-regressions.test.ts` | Option-like git commit, escaping archive symlink, hardlinked and oversized artifacts, secret env inheritance, grandchild timeout, redaction before a trajectory write. |
| `fixtures.test.ts` | Fixture determinism and overrides. |

Run the focused set with:

```bash
npx vitest run --config vitest.offline.config.ts src/eval
```

or `npm test` for the full offline suite.

## Limits

- **Removed tasks read differently.** `diffReports` buckets a baseline-only
  task as `removed`, while `evaluateGate` treats a task missing from either
  side as a failure. Removing a passing task therefore blocks a gate but looks
  neutral in the diff.
- **Benchmark tracks are offline loaders/runners behind an injected
  executor.** SWE-Bench Lite/Verified and Terminal-Bench throw without an
  executor, and no benchmark numbers are claimed. `dirgha eval bench` wires
  them to the agent loop: Terminal-Bench runs setup, the agent and the
  record's test command in one sandbox; SWE-bench clones the record's
  repository at `base_commit` (network or `--repo-cache`), runs the agent in
  the checkout, applies `test_patch` and runs `--test-command` (default
  `python3 -m pytest -q {tests}`), so repositories whose suite needs another
  runner must pass it. After the agent finishes, the executor captures the
  agent's diff, resets the checkout to `base_commit`, re-applies that patch,
  resets the files the record's `test_patch` touches and applies `test_patch`
  — the official harness order — so a test run never sees an unpatched tree.
  The report's `passAt1` is one attempt per task, `costUsd` is
  provider-reported usage (0 when the provider reports no price), and
  `stoppedReason` is `completed` unless a budget or abort ended the run early.
- **`EvalReport` is unvalidated at the boundary.** Producers derive the
  totals, and `EVAL_REPORT_SCHEMA` exists, but nothing enforces it
  automatically.
- **Redaction is pattern-based.** It covers the listed secret shapes; object
  keys are left alone, and a custom pattern list replaces the defaults.

## Governed-workflow fixture suite

`datasets/eval/governed-workflows.json` is one of seven committed deterministic
suites in the same `EvalSuite` schema as `regression-smoke.json`. It holds
twelve fixture tasks that exercise governed-workflow invariants with local
files and Node built-ins only: five `allow` cases (read repo status, run tests,
write the workspace, install an approved dependency, export a report), four
`ask` cases (write outside the workspace, unlisted network host, delete a
tracked file, spend over cap) and three `deny` cases (push a protected branch,
read a secret file, curl-pipe-to-shell). Each case requires a machine-checkable
receipt: decision, rule id, evidence and receipt hash.

The suite is fixture-only: it makes no model claim and reports no benchmark or
model results. Validate it with the suite parser (the command in
`datasets/eval/README.md`, substituting the filename), or run it against a
model with `dirgha eval run datasets/eval/governed-workflows.json` (that path
uses the agent-loop executor and spends tokens).

It also runs through the offline CI gate, with no model or network call. After
`npm ci && npm run build` (Node 22+; CI uses Node 24 and the runner imports
`dist/eval/`), run:

```bash
node scripts/run-eval-ci.mjs --suite datasets/eval/governed-workflows.json
```

`--suite` takes a suite manifest path; without it, every suite in `SUITES`
runs. The report is written to `eval-ci-report/report.json` (or `--out
<path>`) and the command exits `0` when the gate passes. Fixture trees live
under `datasets/eval/fixtures/<suite>/good/<task-id>/` (a `regressed/` overlay
plants the failure each suite must reject), and each suite's `minTotal` in
`SUITES` is pinned to its committed task count with `maxRegressionPp: 0`, so a
dropped case or a flipped one fails the gate for every suite, including
`regression-smoke`.
