# Review #9 - API consistency (Wave 1 eval spine)

- Branch: `feat/2.1.12-evidence-spine`
- Commit reviewed: `3438fca18` (Wave 1 foundation) plus worktree state at review time
- Scope: the 12 Wave 1 modules in `src/eval/` and their tests, cross-checked against
  `COORDINATION.md` ("Wave 1 contracts" 1-12) and `WAVE2.md` ("Review contracts" #9)
- Read-only: no source file was edited by this review.

## Verdict

Every one of the 12 modules exports exactly the names and signatures promised in
`COORDINATION.md`. There is no signature-level contract violation. The drift is at the
seams between modules:

- three representations of usage (`EvalResult.usage`, `TrajectoryUsage`, `BudgetUsage`)
- three artifact-check shapes (`types.ts`, `suite.ts`, `verifier.ts`)
- two exact McNemar implementations (`gate.ts`, `stats.ts`)
- two path-containment implementations (`sandbox.ts`, `verifier.ts`)
- three path-safety policies (`dataset.ts`, `suite.ts`, `sandbox.ts`/`verifier.ts`)
- three error contracts (typed error classes, plain `Error`, result objects) with no shared base

21 findings: **0 High, 9 Medium, 11 Low, 1 Info**.

| ID | Severity | Area | Finding | Key locations |
| --- | --- | --- | --- | --- |
| F1 | Medium | Shared shape | Usage declared three times; budget renames `costUsd` to `usd` | `types.ts:19`, `trajectory.ts:19-23`, `budget.ts:21-26` |
| F2 | Medium | Shared shape | `ArtifactCheck` declared three times | `types.ts:9`, `suite.ts:19`, `verifier.ts:17-21` |
| F3 | Low | Shared shape | Trajectory fingerprint is a loose record, not `EvalFingerprint` | `trajectory.ts:51`, `fingerprint.ts:20-33` |
| F4 | Medium | Dead surface | `acceptCommand` parsed then dropped; no consumer | `suite.ts:20,152-163`, `types.ts:5-12`, `verifier.ts:84` |
| F5 | Medium | Overlap | Two McNemar implementations with different numerics | `gate.ts:74-85`, `stats.ts:98-109` |
| F6 | Medium | Overlap | Two containment checks, throw vs boolean | `sandbox.ts:36-44`, `verifier.ts:34-38` |
| F7 | Medium | Overlap | Regression reimplements artifact verification, weaker | `regression.ts:97-111`, `verifier.ts:40-83` |
| F8 | Low | Overlap | Regression bypasses the sandbox helper and never cleans up | `regression.ts:44`, `sandbox.ts:22-34` |
| F9 | Low | Error contract | No shared error base; typed, plain and result-object errors | `trajectory.ts:54`, `suite.ts:32`, `dataset.ts:27`, `sandbox.ts:41` |
| F10 | Low | Error contract | Two error-message grammars (`path: expected` vs prose) | `trajectory.ts:169`, `suite.ts:44-48`, `dataset.ts:47` |
| F11 | Low | Error contract | Filesystem errors wrapped unevenly | `suite.ts:140-150`, `dataset.ts:97-111,117-120` |
| F12 | Medium | Validation | Duplicate task ids: diff throws, gate silently keeps last | `report-diff.ts:34-43`, `gate.ts:87-91` |
| F13 | Medium | Validation | Missing candidate task: `removed` in diff, `regression` in gate | `report-diff.ts:58-62`, `gate.ts:113-119` |
| F14 | Medium | Validation | Three path-safety policies | `dataset.ts:57-69`, `suite.ts:70-80`, `sandbox.ts:36-44` |
| F15 | Low | Validation | `EvalReport.total` trusted by reporter, ignored by gate/diff | `reporter.ts:36,63`, `gate.ts:107`, `report-diff.ts:36-42` |
| F16 | Low | Validation | Validation posture varies: reject, ignore, clamp | `suite.ts:62-68`, `budget.ts:44-47`, `stats.ts:55` |
| F17 | Low | Validation | `parseTrajectory` does not enforce step index sequence | `trajectory.ts:198-225` |
| F18 | Low | Naming | Gate and diff use different bucket vocabularies | `gate.ts:45-46`, `report-diff.ts:22-25` |
| F19 | Low | Return shape | `toEvalTasks` shallow-copies `expectedArtifact` arrays | `suite.ts:156-158` |
| F20 | Low | Return shape | `verifyCommand` replaces `process.env` instead of merging | `verifier.ts:96` |
| F21 | Info | Style | License header placement varies | `fingerprint.ts:14`, `sandbox.ts:6` |

---

## 1. Shared shapes

### F1 - Usage is declared three times, and the budget renames cost (Medium)

- `types.ts:19` - `usage?: { inputTokens: number; outputTokens: number; costUsd: number }`
- `trajectory.ts:19-23` - `TrajectoryUsage { inputTokens; outputTokens; costUsd }`
- `budget.ts:21-26` - `BudgetUsage { usd; inputTokens; outputTokens; wallMs }`, while
  `budget.ts:69-73` accepts `{ inputTokens; outputTokens; costUsd }` and stores it as `usd`
- `runner.ts:65` feeds only `result.usage` into the budget; a `TaskExecution.trajectory`'s
  usage is never reconciled with it

Impact: reporter, runner and gate each have to choose a shape; `usd` vs `costUsd` invites
mapping mistakes; a run can report one cost in the trajectory and another in the budget.

Recommendation: define `EvalUsage` in `types.ts` (`inputTokens`, `outputTokens`, `costUsd`),
alias `TrajectoryUsage` to it, add `toBudgetUsage(usage, wallMs)` next to `BudgetTracker`, and
document that the budget is fed from `EvalResult.usage` only (or falls back to trajectory usage).

### F2 - Artifact check shape is declared three times (Medium)

- `types.ts:9` - inline `expectedArtifact?: { path; containsAnyOf?; excludes? }`
- `suite.ts:19` - the same inline shape in `EvalTaskSpec`
- `verifier.ts:17-21` - `ArtifactCheck` with the same fields

Impact: adding a field (for example `maxBytes`) requires three edits, and the suite parser can
silently accept fields the verifier does not understand.

Recommendation: make `ArtifactCheck` canonical (move it to `types.ts` if the dependency
direction matters), and import it in `EvalTask` and `EvalTaskSpec`.

### F3 - Trajectory fingerprint is a loose record, not `EvalFingerprint` (Low)

- `trajectory.ts:51` - `fingerprint?: Record<string, string | number | boolean>`, validated by
  `parseFingerprint` at `trajectory.ts:261-274`
- `fingerprint.ts:20-33` - structured `EvalFingerprint`

Impact: there is no conversion helper. Callers must spread the interface into the record, and
the two representations can drift when `EvalFingerprint` gains a field.

Recommendation: export `fingerprintFields(fp): Record<string, string | number | boolean>` from
`fingerprint.ts` and use it wherever a trajectory fingerprint is set; alternatively type the
record field as `EvalFingerprint` (all its leaf values are already allowed).

### F4 - `acceptCommand` and `tags` are parsed but unreachable (Medium)

- `suite.ts:20` declares `acceptCommand`; `suite.ts:107-108` parses it
- `suite.ts:152-163` (`toEvalTasks`) drops it
- `types.ts:5-12` (`EvalTask`) has no `acceptCommand`
- `verifier.ts:84-117` (`verifyCommand`) has no caller

Impact: a suite author can specify an acceptance command and it silently never runs. This is
contract-compliant (`COORDINATION.md:72` explicitly says to drop it), but the feature is dead
across the whole spine, and `tags` has the same problem (no filter consumer).

Recommendation: decide before 2.1.12 - either add `acceptCommand?: string` to `EvalTask` and
have the executor call `verifyCommand`, or remove it from the documented suite schema.

---

## 2. Overlap and duplication

### F5 - Two exact McNemar implementations with different numerics (Medium)

This is the overlap called out in the review brief (`COORDINATION.md:216` mandated a local copy
for Wave 1; Wave 2 is where it should be unified).

- `gate.ts:74-85` - `mcnemarExactTwoSided(b, c)`: starts from `pmf = Math.pow(0.5, n)` and
  recurses forward; returns `Math.min(1, 2 * tail)`
- `stats.ts:98-109` - `mcnemarExactP(aOnly, bOnly)`: same formula but accumulated in log space
  (`logTerm = -n * Math.LN2`), so large discordant counts do not underflow

The math is identical for small `n` and both cap at 1 (gate's 0.625 for `(3, 1)` is asserted at
`gate.test.ts:139-156`; stats' values at `stats.test.ts:133-142` agree). The divergence is
numerical: `Math.pow(0.5, 1075)` underflows to `0` in double precision, so gate would return
`p = 0` - a false "significant" - for very large discordant sets, while `stats.ts` stays finite.
Gate also has no test above a handful of discordant pairs.

A second, smaller drift: `PairedCounts.aOnly`/`bOnly` (`stats.ts:63-69`) do not document which
vector is baseline. With `a = baseline`, `aOnly` is a regression and `bOnly` an improvement, but
callers must infer it.

Recommendation: export `mcnemarExactP` from `stats.ts` and have `gate.ts` import it; delete the
local copy and add one cross-check test (`evaluateGate(...).pValue === pairedComparison(baseline,
candidate).pValue` for a randomized pair of vectors).

### F6 - Two containment checks with different failure modes (Medium)

- `sandbox.ts:36-44` - `assertInside` resolves both paths and throws `Error` on escape
- `verifier.ts:34-38` - private `isInside` returns a boolean; used at `verifier.ts:43` and `:61`

Impact: the verifier cannot reuse the tested sandbox helper, and two copies of the same
`relative()` logic can drift (one already has a `rel === ''` root case, the other documents it).

Recommendation: export a shared `isInside`/`assertInside` and let the verifier wrap it in a
non-throwing check.

### F7 - Regression reimplements artifact verification, with weaker semantics (Medium)

- `regression.ts:97-111` - `checkArtifact` joins `cwd` with `expected.path` and reads it
- `verifier.ts:40-83` - `verifyArtifact` checks containment, file type, symlink realpath, then
  content

Impact: regression's version has no containment check (`join(cwd, expected.path)` at
`regression.ts:100` escapes on `..`), no `isFile` check, no symlink check, and different reason
text (`artifact lacks any of expected markers` vs `artifact lacks any of: ...`).
`loadTasksFromJson` (`regression.ts:113-116`) casts arbitrary JSON, so a crafted dataset path can
read outside the sandbox.

Recommendation: replace `checkArtifact(cwd, task)` with `verifyArtifact(cwd, expected)` and
delete the duplicate.

### F8 - Regression bypasses the sandbox helper and never cleans up (Low)

- `regression.ts:44` - `mkdtempSync(join(tmpdir(), 'dirgha-eval-'))`
- `sandbox.ts:22-34` - `createSandbox` with idempotent cleanup

Impact: temp directories leak after every task, the sync call blocks an already-async path, and
the prefix duplicates `sandbox.ts:19`.

Recommendation: use `createSandbox()` and call `cleanup()` in a `finally`.

---

## 3. Error contracts

### F9 - No shared error base; three error contracts (Low)

- Typed classes: `TrajectoryError` (`trajectory.ts:54-59`), `EvalSuiteError` (`suite.ts:32-37`),
  `DatasetManifestError` (`dataset.ts:27-32`)
- Plain `Error`: `sandbox.ts:41`, `report-diff.ts:38`, `stats.ts:78`
- Result objects by design: `verifier.ts:23-32`

Impact: callers cannot catch eval errors as a family, and the choice per module is undocumented.

Recommendation: add `EvalError extends Error` in `types.ts` (or a new `errors.ts`) and extend it
from the three classes; document that verifiers return results instead of throwing.

### F10 - Two error-message grammars (Low)

- Path-prefixed: `trajectory.ts:169` (`${path}: ${message}`), `suite.ts:44-48`
- Prose: `dataset.ts:47`, `:66`, `:76`, `:84`, `:90` (`manifest.<field> must be ...`)

Impact: inconsistent developer experience; tests match two different regex styles.

Recommendation: standardize on `<path>: expected <thing>` for every parser.

### F11 - Filesystem errors are wrapped unevenly (Low)

- `suite.ts:140-150` - `readFile` happens outside the try, so a missing file rejects with raw `ENOENT`
- `dataset.ts:97-111` - read and JSON errors both wrapped in `DatasetManifestError`
- `dataset.ts:117-120` - `verifyDatasetChecksum` lets `readFile` throw raw

Impact: callers must handle typed and raw errors depending on the function.

Recommendation: wrap I/O in the module error for `load*`; for the checksum either wrap or return
`false` on a missing file, and document the choice.

---

## 4. Validation behavior

### F12 - Duplicate task ids: throw in one consumer, silently overwrite in another (Medium)

- `report-diff.ts:34-43` - throws `duplicate task id in <label> report: <id>`
- `gate.ts:87-91` - `map.set(result.taskId, result.ok)`, so the last duplicate wins

Impact: the same malformed report is rejected by the diff but gated on the last result.

Recommendation: one shared `indexResultsById(report)` helper used by both, with a documented
policy. Throwing is recommended (report-diff already tests it at `report-diff.test.ts:120-130`).

### F13 - Missing candidate task is `removed` in diff but `regression` in gate (Medium)

- `report-diff.ts:58-62` - baseline-only task goes to the `removed` bucket
- `gate.ts:113-119` - missing candidate is treated as `false`, so a previously passing task is a regression

Both behaviors are locked by tests (`report-diff.test.ts:97-104`, `gate.test.ts:100-111`), so
this is an intentional-but-undocumented split, not an accident.

Impact: removing a passing task blocks a gate but reads as neutral in the diff. Because the gate
uses the union of ids (`gate.ts:102-107`), added tasks also inflate `minTotal`, so a small
overlapping sample can pass the minimum.

Recommendation: document the difference in both headers, or make gate consume `ReportDiff` so
there is one classification. If removal should be neutral, add a policy flag such as
`treatRemovedAs: 'fail' | 'ignore'`.

### F14 - Three path-safety policies (Medium)

- `dataset.ts:57-69` - rejects any `..` segment, absolute paths and Windows drive letters
- `suite.ts:70-80` - normalizes and rejects only escapes, so `a/../b.txt` is accepted
  (`suite.test.ts:191`)
- `sandbox.ts:36-44` and `verifier.ts:40-45` - resolve, then containment-check

`dataset.test.ts:69-77` rejects inputs that `suite.test.ts:191` accepts. Each policy is safe in
isolation, but the rule is implicit and context-dependent.

Recommendation: one helper with an explicit policy argument (`noDotDot` for cache/manifest
paths, `containment` for sandbox paths) and a comment per module stating which policy it uses.

### F15 - `EvalReport.total` is trusted by one consumer and ignored by others (Low)

- `reporter.ts:36,63` compute the pass rate and Wilson interval from `report.total` (current
  worktree; the same use was `reporter.ts:11` at `3438fca18`)
- `gate.ts:107` and `report-diff.ts:36-42` use `report.results`
- Fixtures explicitly allow `total` to differ from `results.length` (`fixtures.test.ts:72-78`)

Impact: a report with inconsistent totals renders one pass rate and gates another.

Recommendation: derive totals from results in consumers, or add `validateEvalReport(report)`
and call it at the boundary.

### F16 - Validation posture varies: reject, ignore, clamp (Low)

- Reject: `suite.ts:62-68`, `dataset.ts:79-93`
- Ignore: `budget.ts:44-47` treats invalid caps as uncapped
- Clamp: `trajectory.ts:159-166`, `stats.ts:55`, `redact.ts:80-83`

Impact: callers cannot predict whether a bad value throws or is silently coerced.

Recommendation: document the rule ("parsers reject untrusted input; runtime trackers clamp"),
and make the budget cap behavior explicit rather than silent.

### F17 - `parseTrajectory` does not enforce step index sequence (Low)

- `trajectory.ts:198-225` validates that `index` is a non-negative integer only
- `appendStep` (`trajectory.ts:85-96`) guarantees `index === steps.length`

Impact: a stored record can have duplicate or out-of-order indices and still parse, while
downstream consumers assume `index` is the position.

Recommendation: validate `index === i` in the mapping at `trajectory.ts:127`.

---

## 5. Naming and return shapes

### F18 - Gate and diff use different vocabularies for the same buckets (Low)

- `gate.ts:45-46` - `regressions: string[]`, `improvements: string[]`
- `report-diff.ts:22-25` - `regressed: TaskDiff[]`, `improved: TaskDiff[]`

Impact: composing a gate decision with a diff requires translation, and the tenses disagree.

Recommendation: align the names (`regressed`/`improved`) and consider having `GateDecision`
carry `TaskDiff[]` or reuse `ReportDiff`.

### F19 - `toEvalTasks` shallow-copies `expectedArtifact` (Low)

- `suite.ts:156-158` - `{ ...task.expectedArtifact }`
- The test only proves `path` isolation (`suite.test.ts:267-273`)

Impact: mutating `tasks[0].expectedArtifact.containsAnyOf` mutates the suite.

Recommendation: copy the arrays as well, or `structuredClone` the artifact.

### F20 - `verifyCommand` replaces `process.env` instead of merging (Low)

- `verifier.ts:96` - `env: opts?.env ?? process.env`

Impact: passing `{ FOO: '1' }` drops `PATH` and every other variable. The test passes
`{ ...process.env, ... }` (`verifier.test.ts:145-151`), which hides the behavior.

Recommendation: document "env replaces" or merge by default
(`env: { ...process.env, ...opts?.env }`).

### F21 - License header placement varies (Info)

- Line 1 comment: `trajectory.ts:1`, `suite.ts:1`, `budget.ts:1`, `stats.ts:1`, `dataset.ts:1`,
  `report-diff.ts:1`, `gate.ts:1`, `redact.ts:1`, `verifier.ts:1`
- Inside the doc comment: `fingerprint.ts:14`, `sandbox.ts:6`

Impact: cosmetic only; a grep-based header check would miss the two.

Recommendation: standardize on line 1.

---

## Minimal unification list

Ordered by payoff, each item is a single small change:

1. **One McNemar.** Export `mcnemarExactP` from `stats.ts`; delete `gate.ts:74-85` and import it. (F5)
2. **One usage type.** Add `EvalUsage` to `types.ts`; alias `TrajectoryUsage`; add a budget adapter. (F1)
3. **One artifact check.** Make `ArtifactCheck` canonical and reuse it in `EvalTask`/`EvalTaskSpec`. (F2)
4. **One result indexer.** Shared `indexResultsById` with a throw-on-duplicate policy for gate and diff. (F12)
5. **One removed-task policy.** Either gate consumes `ReportDiff`, or both headers document the split. (F13)
6. **One containment helper.** Verifier imports the sandbox helper; regression uses `verifyArtifact`. (F6, F7)
7. **One path-policy helper** with an explicit policy argument. (F14)
8. **One decision on `acceptCommand`**: wire it through `EvalTask` or delete it from the schema. (F4)

## Must fix before 2.1.12

1. F5 - single McNemar implementation (gate currently can underflow to a false `p = 0`).
2. F7 - regression must use `verifyArtifact`; its `join(cwd, path)` can leave the sandbox.
3. F12 - duplicate task-id policy shared by gate and report-diff.
4. F13 - removed-task semantics documented or aligned between gate and diff.
5. F4 - `acceptCommand`: wire it or remove it from the documented suite format.
6. F1 - shared usage type before runner/reporter/gate integration hardens three shapes.
7. F2 - canonical `ArtifactCheck` before more consumers copy the inline shape.

## What is already consistent

- All 12 modules match their contracted export names and signatures; the only additions are
  structurally identical named interfaces (`BudgetRemaining`, `CollectFingerprintInput`).
- All parsers (`parseTrajectory`, `parseEvalSuite`, `parseDatasetManifest`) reject
  `schemaVersion !== 1`, drop unknown fields, and build fresh objects instead of mutating input.
- All validators that name a field use a path-like prefix, and the three typed error classes set
  `this.name`.
- `BudgetTracker` respects the contract order (`usd`, `input_tokens`, `output_tokens`,
  `wall_time`), `>=` exhaustion, and clamped `remaining()`.
- `stats.ts` and `gate.ts` agree mathematically for small samples; the drift is numerical
  robustness, not formula.
- Tests are offline and deterministic; the only environment dependencies are `git`, `tar`,
  `node` and `sleep` in the sandbox/verifier tests, guarded by platform checks where needed.

## Integration notes (not counted as findings)

- `src/eval/index.ts` still exports only `types`, `regression`, `reporter`, `swe-bench` and
  `terminal-bench`; the Wave 1 modules, `runner.ts` and `policy-presets.ts` are not re-exported
  yet. `WAVE2.md` assigns `eval/index.ts` to Wave 2b.
- `runner.ts` and `policy-presets.ts` landed while this review was in progress; they were read
  only to check how they consume Wave 1 APIs (`runner.ts:65`), not reviewed as implementations.
