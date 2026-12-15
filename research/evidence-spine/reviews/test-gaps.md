# Review #10 - Test gaps (Wave 1 eval modules)

- Branch: `feat/2.1.12-evidence-spine`
- Scope: the 12 Wave 1 modules in `src/eval/` and their 12 test files in `src/eval/__tests__/` (Wave 2 files excluded).
- Method: read every module and test file, mapped exported behaviors to branches, checked negative paths and environment dependencies. Tests were not run (review is read-only; the full suite is off-limits while workers are mid-flight).

## Inventory

185 `it` cases, ~191 runtime cases (fingerprint's `it.each` expands to 7; verifier has 2 `test.runIf`).

| Module | Test file | Cases | Coverage verdict |
|---|---|---|---|
| `budget.ts` | `budget.test.ts` | 9 | Strong; a few trivial variants missing |
| `dataset.ts` | `dataset.test.ts` | 14 | Good, but path-safety and checksum negatives incomplete |
| `fingerprint.ts` | `fingerprint.test.ts` | 12 (18 runtime) | Good for injected git; real git path untested |
| `gate.ts` | `gate.test.ts` | 19 | Good; duplicate ids, zero-baseline cost, large-n p untested |
| `redact.ts` | `redact.test.ts` | 17 | Good; several default-pattern variants untested |
| `report-diff.ts` | `report-diff.test.ts` | 8 | Complete for all observable branches |
| `sandbox.ts` | `sandbox.test.ts` | 10 | Good; negative git/tar path and leftover temp dir untested |
| `stats.ts` | `stats.test.ts` | 20 | Good for small samples; log-space large-n path untested |
| `suite.ts` | `suite.test.ts` | 22 | Very good; directory read and `a/..` boundary untested |
| `trajectory.ts` | `trajectory.test.ts` | 26 | Very good; missing required step fields and index ordering untested |
| `verifier.ts` | `verifier.test.ts` | 18 | Good; signal exit fallback, disabled timeout, maxBuffer untested |
| `fixtures.ts` | `fixtures.test.ts` | 10 | Complete |

Roughly 35 identifiable untested branch/variant cases across the 12 files.

## Findings

### High

**T1. `gate.ts` and `stats.ts` implement McNemar differently and no test cross-checks them. `gate.ts:74-85` underflows.**
`gate.ts` computes the tail from `Math.pow(0.5, n)` directly; `stats.ts:98-108` accumulates in log space. I evaluated both on the same inputs:

| discordant (b, c) | gate p | stats p |
|---|---|---|
| 5, 0 | 0.0625 | 0.0625 |
| 3, 1 | 0.625 | 0.625 |
| 300, 300 | 1 | 1 |
| 600, 600 | **0** | **1** |
| 1075, 1075 | **0** | **1** |

At 600 discordant pairs `0.5^1200` underflows to 0, so the gate reports p = 0 (maximally "significant") for a perfectly balanced comparison. A gate configured with `requireSignificance` would pass a no-op change. The gate test only covers b/c of 1-3 (`gate.test.ts:139-174`); `stats.test.ts:133-146` only covers small counts too. No test asserts the two implementations agree.

**T2. `fingerprint.ts` real-git path is entirely untested.**
`fingerprint.test.ts:100-107` only exercises the failure path by using a nonexistent cwd. The success branches in `readGitState` (`fingerprint.ts:92-110`) - sha found, `dirty` true and false - never run. Also `fingerprint.ts:126-128` sets `gitDirty` when it is `false`; no assertion checks the falsy value survives (the only dirty assertion is `true` at `fingerprint.test.ts:78`). A regression that dropped `gitDirty: false` would still pass all tests, and `fingerprintKey` would silently change.

**T3. `dataset.ts` path-safety negatives are incomplete; checksum has no failure negative.**
`assertSafeRelativePath` (`dataset.ts:57-69`) is documented as checking both separators, but `dataset.test.ts:69-77` only tests a Windows-style *drive* path, never a backslash traversal such as `..\\secrets.jsonl` or `data\\..\\..\\x`. The normalization at `dataset.ts:58` is the security-relevant line and its `..`-after-normalization behavior is unpinned. Separately, `verifyDatasetChecksum` (`dataset.ts:117-121`) has no test for a missing file: `readFile` rejects with a raw ENOENT, unlike every other loader in the module which wraps errors - an unhandled-rejection shape nobody has pinned.

### Medium

**T4. `verifier.ts` exit-code mapping branches untested (`verifier.ts:107-113`).**
Only the numeric-exit and timeout branches are covered (`verifier.test.ts:153-179`). The fallback `typeof errorCode === 'number' ? errorCode : 1` for a signal-killed child is untested, and `timeoutMs: 0` (disabled timeout, `verifier.ts:95`) is untested. The `artifact unreadable` branch (`verifier.ts:65-68`) is untestable as root and has no test; fine to leave, but note it.

**T5. `gate.ts` cost branch with a zero baseline untested (`gate.ts:154`).**
`before > 0 ? ... : after > before ? Infinity : 0`: with `baselineCostUsd: 0` and `candidateCostUsd > 0` the increase is `Infinity` and the reason formats as "Infinity%". Only the normal and falling-cost cases are tested (`gate.test.ts:205-239`). Also no test covers NaN costs being ignored.

**T6. `gate.ts` silently accepts duplicate task ids (`gate.ts:87-91`).**
`okByTask` is a `Map`, so the last result wins. `report-diff.ts:34-43` throws on duplicates and `report-diff.test.ts:120-130` pins that; the gate has no equivalent test or behavior. Two reports with duplicated ids could produce a surprising lift with no signal.

**T7. `trajectory.ts` validator negatives incomplete (`trajectory.ts:198-225`).**
Tests cover a bad type, negative index, bad role, non-boolean `ok`, and bad usage numbers, but not: a step missing `at` (`steps[i].at` path), a step missing `usage` fields, a record missing `usage`, or non-string `endedAt`/`provider`/`reason`. Also `parseTrajectory` never checks that step indexes are sequential or match array position - a step `{index: 5}` at position 0 parses fine - and no test pins either the permissive or strict behavior.

**T8. `redact.ts` default-pattern variants untested.**
- `BEARER_PATTERN` is case-insensitive (`redact.ts:22`) but only `Bearer` is tested (`redact.test.ts:25-29`); `bearer abc` is unpinned.
- `ASSIGNMENT_PATTERN` value terminators `[^\s,;&}]+` (`redact.ts:30`) are untested: `API_KEY=abc; echo hi` should redact `abc` only. Single-quoted values and quoted values containing spaces are also untested.
- `redactValue` with custom `patterns` (passed through to leaves) and non-finite `maxDepth` (`redact.ts:80-83`: NaN/Infinity -> 8, negative -> 0, fractional -> floor) are untested.

**T9. `suite.ts` `loadEvalSuite` on a directory (`suite.ts:140-150`).**
`dataset.ts` wraps read errors in its own error type; `suite.ts` does not. `loadEvalSuite(dir)` rejects with a raw EISDIR. `suite.test.ts:228-230` only tests a missing file and does not assert the error type. Also `parseArtifactPath` with `a/..` (normalizes to `.`, stays inside) has no test, and the `isAbsolute(normalized)` branch after normalization (`suite.ts:76`) is Windows-only and untested on Linux.

**T10. `sandbox.ts` negative archive path and leftovers untested.**
`materializeGitArchive` (`sandbox.ts:46-57`) is only tested for success. An invalid commit should reject and still remove the temp tar dir (the `finally` at `sandbox.ts:54-56`). No test asserts no `dirgha-git-archive-*` directory is left behind or that `dest` is untouched on failure.

### Low

**T11. `stats.ts` input guards untested.** `wilsonInterval` with negative/NaN `total` or NaN `successes` (`stats.ts:23-25`), and `percentile` with NaN `p` (`stats.ts:52-61`, returns NaN today). The log-space McNemar path at large discordant counts (`stats.ts:98-108`) is untested - see T1.

**T12. `report-diff.ts` duplicate error label unasserted.** `indexById` names `baseline`/`candidate` (`report-diff.ts:34-43`) but the tests only match `/duplicate task id.*dup/`.

**T13. `budget.ts` trivial variants.** Fractional caps (accepted), `-0` caps (treated as an immediate cap), and `addUsage({})` are untested. Low risk; behavior is coherent.

## Flaky or environment-dependent tests

1. **`sandbox.test.ts:103-126` (`materializeGitArchive`)** - requires `git` and `tar` on PATH and is not platform-guarded. It configures `user.email`, `user.name` and `gpgsign`, which is good, but a CI image without `tar` (or Windows without git) fails for environmental reasons. Severity: medium.
2. **`verifier.test.ts:174-179` (timeout)** - guarded to non-Windows and robust (5 s vs 100 ms), but timing-based and depends on `sleep`; low flake risk.
3. **`verifier.test.ts:127-172`** - every test shells out to `node -e ...`; fine in practice because vitest runs under node, but it depends on `node` being on PATH in the spawned shell.
4. **`fingerprint.test.ts`** - deliberately avoids environment dependence by using a nonexistent cwd; that is also why the real-git path is untested (T2). Deterministic as written.
5. **`suite.test.ts:228-230`** - missing-file test uses a fixed tmpdir subpath; deterministic in practice.
6. Temp-dir tests (`dataset`, `sandbox`, `suite`, `verifier`) clean up in `afterEach`/`finally`; no leaks found.

No network use, no real model calls, no wall-clock reads in assertions (fake timers restore correctly in `trajectory.test.ts` and `fixtures.test.ts`).

## Top 10 tests to add

1. **Cross-module McNemar agreement** - `gate.test.ts` and `stats.test.ts` (or a shared property test).
   Scenario: 600 regressions and 600 improvements; also 100 vs 50.
   Assertion: `evaluateGate(...).pValue === pairedComparison(...).pValue` and `toBeGreaterThan(0.5)` for the balanced case; currently gate returns `0`, stats returns `1`. This is the one test that would have caught T1.
2. **`verifyDatasetChecksum` missing file** - `dataset.test.ts`.
   Scenario: `verifyDatasetChecksum(join(dir, 'missing.bin'), 'a'.repeat(64))`.
   Assertion: `await expect(...).rejects.toThrow()` (pin the raw ENOENT or wrap it - decide and assert).
3. **`dataset.ts` backslash traversal** - `dataset.test.ts`.
   Scenario: `parseDatasetManifest(valid({ path: '..\\secrets.jsonl' }))` and `'data\\..\\..\\x'` (JS literals: one backslash separator).
   Assertion: throws `DatasetManifestError` (the code claims both separators are checked; only the drive-letter case is tested).
4. **Real git fingerprint** - `fingerprint.test.ts`.
   Scenario: throwaway `git init` repo, one commit, `collectFingerprint({ cwd: repo, model, suite })` without injected git; then modify a tracked file and repeat.
   Assertion: `gitSha` equals `git rev-parse HEAD`, first `gitDirty === false`, second `gitDirty === true`.
5. **Signal-killed command** - `verifier.test.ts` (`runIf(process.platform !== 'win32')`).
   Scenario: a command that kills its own process with SIGKILL, e.g. `node -e "process.kill(process.pid, 'SIGKILL')"`.
   Assertion: `ok === false`, `exitCode === 1`, reason matches `exit code 1`.
6. **Zero-baseline cost** - `gate.test.ts`.
   Scenario: equal reports, `baselineCostUsd: 0`, `candidateCostUsd: 1`, policy `{ maxCostIncreasePct: 10 }`.
   Assertion: `pass === false` and a reason containing `cost increase`.
7. **Gate duplicate task ids** - `gate.test.ts`.
   Scenario: baseline results with `taskId: 'dup'` twice (pass then fail).
   Assertion: preferred `expect(() => evaluateGate(...)).toThrow(/duplicate task id/)` (align with `report-diff`); if last-wins is intended, assert the lift/regression outcome explicitly.
8. **Trajectory missing required fields** - `trajectory.test.ts`.
   Scenario: delete `at` from `steps[0]`; delete `usage` from the record.
   Assertion: throws `TrajectoryError` matching `/steps\[0\]\.at/` and `/usage/`. Add a companion test for non-sequential step indexes pinning the intended policy.
9. **Redact pattern variants** - `redact.test.ts`.
   Scenario: `redactText('authorization: bearer abc123')`, `redactText('API_KEY=abc; echo hi')`, `redactText("PASSWORD='a b'")`.
   Assertion: `'authorization: bearer [REDACTED]'`, `'API_KEY=[REDACTED]; echo hi'`, `'PASSWORD=[REDACTED]'`.
10. **`loadEvalSuite` on a directory** - `suite.test.ts`.
    Scenario: `loadEvalSuite(dir)` where `dir` is a temp directory.
    Assertion: `rejects.toBeInstanceOf(EvalSuiteError)` (requires wrapping the read, as `dataset.ts` does) - at minimum `rejects.toThrow()`.

## Must fix before 2.1.12

1. Fix `gate.ts`'s McNemar underflow (T1) - reuse the log-space form from `stats.ts` - and add the cross-check test.
2. Add tests for the real-git fingerprint path and `gitDirty: false` (T2).
3. Add the dataset backslash-traversal and missing-checksum negatives (T3).
4. Decide and pin duplicate-id behavior in `gate.ts` (T6).
5. Pin the verifier signal exit code and disabled-timeout behavior (T4).

Not blocking: T5, T7-T13.
