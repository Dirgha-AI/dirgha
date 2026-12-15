# Final verification (verifier #1)

- Branch: `feat/2.1.12-evidence-spine`
- HEAD: `252a1cb62 feat(eval): eval CLI, schemas, replay, compare and type unification`
- Base: `50a35edf1` (merge into integ)
- Worktree: `/tmp/opencode/dirgha-evidence` (read-only on source; no source or test edits, nothing committed)
- Date: 2026-12-15
- Toolchain: Node v22.23.5 linux-x64, vitest 5.1.2, local untracked `node_modules`

## Verdict

**PASS.** All executable gates pass with zero failures and zero flakes observed.

| Check | Result | Counts |
| --- | --- | --- |
| vitest (eval + eval CLI) | PASS | 25/25 files, 423/423 tests, 0 failed |
| tsc --noEmit | 0 errors in `src/eval` + `src/cli` | 99 pre-existing env errors elsewhere |
| capability bench self-test | PASS | 48 assertions |
| regression-smoke vs `EVAL_SUITE_SCHEMA` | VALID | 5 tasks, 0 schema errors |

## 1. Unit + CLI tests

Command:

```
npx --no-install vitest run src/eval/__tests__/ src/cli/subcommands/__tests__/eval.test.ts
```

Exact output (run 1):

```
(!) Your Vite config uses features that are unsupported by `configLoader: 'native'`, which is planned to become the default in a future major version of Vite:
  - import "./vitest.offline.config" without a file extension (vitest.config.ts:4:25). Add the file extension
Set `VITE_CONFIG_NATIVE_IGNORE_WARNING=true` to suppress this warning.

 RUN  v5.1.2 /tmp/opencode/dirgha-evidence


 Test Files  25 passed (25)
      Tests  423 passed (423)
   Start at  14:19:07
   Duration  8.44s (tests 72%, import 10%, transform 9%, setup 6%, worker 3%)
```

Exit code: `0`.

Re-run to check for flakes (same command, filtered to summary lines):

```
 Test Files  25 passed (25)
      Tests  423 passed (423)
   Duration  7.91s (tests 73%, import 10%, transform 8%, setup 6%, worker 3%)
```

Exit code: `0`. Identical pass counts on both runs; **no failing or flaky test observed**. The only warning is the pre-existing Vite config-loader deprecation notice (not a test failure).

## 2. Typecheck

Command:

```
npx --no-install tsc --noEmit
```

Exit code: `2`. Total: **99 errors** (61 x TS2307, 38 x TS7006).

Breakdown:

| Scope | Errors | Cause |
| --- | --- | --- |
| `src/eval/` | **0** | — |
| `src/cli/` | **0** | — |
| `src/state/` | 23 | TS2307 `Cannot find module 'better-sqlite3'` (optional dependency not installed) |
| `src/tui/` | 76 | 38 x TS2307 `Cannot find module 'ink'`/`'ink-text-input'` + 38 downstream TS7006 implicit-any |

Representative exact lines:

```
src/state/db.ts(33,17): error TS2307: Cannot find module 'better-sqlite3' or its corresponding type declarations.
src/tui/ink/App.tsx(18,56): error TS2307: Cannot find module 'ink' or its corresponding type declarations.
src/tui/ink/App.tsx(459,13): error TS7006: Parameter 'ch' implicitly has an 'any' type.
```

These are pre-existing environment-resolution noise, not branch regressions:

- `better-sqlite3`, `ink` and `ink-text-input` are absent from the local `node_modules` (`package.json` lists them; the install is partial).
- The branch does not touch those trees: `git diff --stat 50a35edf1..HEAD -- src/state src/tui` is empty. The last commit touching them is `c2968d3c8`, an ancestor of the branch base.
- Every changed file under `src/` is in `src/eval/` or `src/cli/`, and both are clean under `tsc --noEmit`.

## 3. Capability bench self-test

Command:

```
node bench/capability-bench.mjs --self-test
```

Exact output:

```
capability-bench self-test passed (48 assertions)
```

Exit code: `0`. **PASS** (48/48 assertions).

## 4. Dataset schema validation

One-off script kept outside the checkout (`/tmp/opencode/validate-smoke.mts`), run with `node --experimental-strip-types`; it imports `EVAL_SUITE_SCHEMA` and `validateAgainstSchema` from `src/eval/schema.ts` and validates `datasets/eval/regression-smoke.json` without writing anything back.

Command:

```
node --experimental-strip-types /tmp/opencode/validate-smoke.mts
```

Exact output:

```
dataset: /tmp/opencode/dirgha-evidence/datasets/eval/regression-smoke.json
suite name: regression-smoke
tasks: 5
negative control errors (expected >= 2): 2
  - $.schemaVersion: expected one of 1
  - $.tasks[0]: missing required property "prompt"
VALID: 0 schema errors against EVAL_SUITE_SCHEMA
```

Exit code: `0`. The dataset (5 tasks) validates with **0 errors**. The in-memory negative control (schemaVersion set to 2, `prompt` removed from task 0) produced exactly the 2 expected errors, so the VALID result is not vacuous.

## Failures and flakes

- Failures: **none** in any of the four checks.
- Flakes: **none** observed (vitest run twice with identical 423/423 pass counts; bench self-test and schema check are deterministic single runs).
- Out-of-scope noise: 99 `tsc` errors from missing `better-sqlite3`/`ink` packages in `src/state` and `src/tui` (pre-existing, untouched by this branch).

## Pass/fail counts

- Tests: **423 passed / 0 failed** (25 test files).
- Bench assertions: **48 passed / 0 failed**.
- Schema validation: **1 dataset valid / 0 invalid**, negative control caught **2/2** injected defects.
- Typecheck: **0 errors in the changed surface** (`src/eval` + `src/cli`); 99 pre-existing errors outside it.
