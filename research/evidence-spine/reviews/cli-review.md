# CLI review: `dirgha eval` (verifier #3)

- Branch: `feat/2.1.12-evidence-spine`
- HEAD: `252a1cb62 feat(eval): eval CLI, schemas, replay, compare and type unification`
- Scope: `src/cli/subcommands/eval.ts`, `src/cli/subcommands/__tests__/eval.test.ts`,
  `src/cli/subcommands/index.ts`, `src/cli/help-text.ts`,
  `src/eval/{runner,reporter,gate,policy-presets,trajectory-io,replay}.ts`
  (adjacent modules cited where the CLI depends on them)
- Mode: read-only on source. No source or test edited, nothing committed.
  The only file written is this review.
- Date: 2026-12-15
- Toolchain: Node v22.23.5 linux-x64, vitest 5.1.2, local untracked `node_modules`.

## Verdict

**24 findings: 2 High, 6 Medium, 16 Low.**

The CLI is cleanly structured and the lazy-import claim is real (measured, not
assumed): the static entry graph is 41 KB with 12 local modules and no
kernel/provider/tool import, while the agent-loop executor (436 KB) and
`cli/config` load as dynamic chunks. Exit-code taxonomy, path resolution and
the `run --gate` → `gate` round-trip are consistent.

The two High findings are about `run` promising more than it delivers: the
suite schema and the shipped smoke suite declare artifact checks, acceptance
commands and per-task timeouts, and the `run` path silently ignores all three;
and the shipped `npm run eval:smoke` gate can never pass because the smoke
suite has 5 tasks while the gate's default `minTotal` is 10. The `run`
execution path (after suite loading) is also entirely untested, which is why
neither defect is caught.

## Findings

### High

#### H1. `run` silently ignores `expectedArtifact`, `acceptCommand` and per-task `timeoutMs`

`EvalSuite` parses all three (`src/eval/suite.ts:106-115`) and `toEvalTasks`
carries them onto the runtime task (`src/eval/suite.ts:154-165`,
`src/eval/types.ts:29-40`), but `runCommand` executes with the plain
agent-loop executor (`src/cli/subcommands/eval.ts:249-259`), which reads only
`prompt`, `system` and `maxTurns` (`src/eval/executors/agent-loop.ts:148-199`).
A repo-wide grep finds no runtime consumer for `acceptCommand` at all, and
`expectedArtifact` is consumed only by `runRegressionSuite`
(`src/eval/regression.ts:24-49`, `:69-77`).

This is not hypothetical. The shipped smoke suite declares an
`expectedArtifact` on every task and an `acceptCommand` on three
(`datasets/eval/regression-smoke.json:7-60`), and its description claims to
cover "artifact checks, acceptance commands, tags, turn limits and timeouts".
`npm run eval:smoke` (`package.json:81`) runs exactly that suite through this
CLI, so a task can be reported `pass` without ever producing or verifying its
artifact, and `acceptCommand` never runs.

Fix: run suites through an executor that verifies artifacts and runs the
acceptance command (the regression executor already verifies
`expectedArtifact` at `regression.ts:38-77`; no executor runs
`acceptCommand` yet), or reject suites that declare these fields in `run`
with a usage error. Do not keep silently dropping them.

#### H2. `npm run eval:smoke` can never pass its gate: 5 tasks vs default `minTotal` 10

`gate` defaults `minTotal` to 10 (`src/eval/gate.ts:60-69`) and fails below it
(`:121-123`). The `smoke` preset only overrides `maxRegressionPp` and
`requireSignificance` (`src/eval/policy-presets.ts:21-24`), and
`datasets/eval/regression-smoke.json` has exactly 5 tasks. Verified with a
perfect 5/5 report:

```
$ dirgha eval gate five.json five.json --preset smoke
gate: FAIL
lift: 0pp
p-value: 1
regressions: none
improvements: none
  - too few tasks: 5 < 10
EXIT:1
```

So the documented pre-merge check is guaranteed to fail regardless of the
run's quality, and a user who "fixes" it by ignoring the gate has no signal
left. Fix: set `minTotal: 5` (or 0) in the `smoke` preset, lower the default,
or grow the smoke suite. Also document the floor in `eval --help`
(`src/cli/subcommands/eval.ts:51-58`), which currently does not mention it.

### Medium

#### M1. Second replay implementation already disagrees with `src/eval/replay.ts`

`eval.ts` re-implements replay as `replayReport` (`src/cli/subcommands/eval.ts:178-209`)
even though `src/eval/replay.ts` was added in the same commit and exports
`replayTrajectory`/`replayTrajectories`. Concrete divergences:

- **Unfinalized reason.** The CLI keeps `record.reason` when present
  (`eval.ts:181-187`); the library always returns `UNFINALIZED_REASON`
  (`src/eval/replay.ts:31`, `:38`). An unfinalized record with
  `reason: "all checks passed"` replays through the CLI as
  `{ ok: false, reason: "all checks passed" }` (verified with a one-line JSONL
  file); the library returns `"unfinalized trajectory: missing final outcome"`.
  A failed result carrying a pass-looking reason is exactly what the library
  was written to prevent.
- **Report metadata.** The CLI uses the first record's `suite`/`model` and
  `startedAt` (`eval.ts:197-207`); the library uses suite `replay`, lists the
  distinct models and takes the latest recorded timestamp
  (`src/eval/replay.ts:54-68`, `:76-89`).

Both behaviours are pinned by separate tests: `eval.test.ts:273-276` expects
`'trajectory not finalized'`, `replay.test.ts:93-111` expects
`UNFINALIZED_REASON`. `docs/eval-harness.md:843-847` acknowledges two
implementations but claims they agree on verdict semantics and differ only in
metadata; the reason difference is not metadata.

Fix: delete `replayReport`; `replayCommand` should call
`replayTrajectories(resolve(cwd, path))`. One implementation, one test.

#### M2. `run` exits 0 when every task failed, and when the run stopped early

`stoppedReason` is only printed to stderr (`src/cli/subcommands/eval.ts:260-262`)
and the command returns `gateFailed ? 1 : 0` (`:294`). Executor throws are
turned into failed results by the runner (`src/eval/runner.ts:115-120`), so even
a completely misconfigured run exits 0. Verified with a 1-task suite and an
unconfigured model:

```
[1/1] t1: fail                       # stderr
| `t1` | fail | 3ms | executor error: No provider configured for model ... |
EXIT:0
```

The documented contract only promises exit 1 for a runtime error or a failed
gate (`docs/eval-harness.md:769`), and `package.json:81` wraps the smoke run in
`--gate`, so this is contract-consistent. It is still a CI footgun: without
`--gate`, a red run looks green. Fix: exit non-zero when
`stoppedReason !== 'completed'`, add `--fail-on-fail`, or state the exit-0
behaviour prominently in `eval --help`.

#### M3. No abort handling and no partial persistence: Ctrl-C loses the whole run

The runner supports `signal` and stops between tasks (`src/eval/runner.ts:39`,
`:65-68`), but `runCommand` never passes one (`eval.ts:250-259`). The CLI's
SIGINT handler exists only on the interactive/agent path
(`src/cli/main.ts:620-629`), not on subcommand dispatch. Report and
trajectories are written only after `runEvalSuite` resolves
(`eval.ts:277-292`), so interrupting a long (and paid) run discards every
result and trajectory.

Fix: install SIGINT/SIGTERM → `AbortController`, pass `signal`, and write the
partial report/trajectories in a `finally` (the runner already returns the
partial outcome on abort).

#### M4. Per-task `timeoutMs` is parsed but never enforced

`suite.ts:113-114` keeps `timeoutMs` and `toEvalTasks` copies it
(`:164`), but the CLI never passes `taskTimeoutMs` (`eval.ts:250-259`; the
option exists at `src/eval/runner.ts:48`, `:74`) and the agent-loop executor
never reads `task.timeoutMs` (`agent-loop.ts:148-199`). One hung provider or
tool call hangs the entire eval run, and the runner's timeout support is dead
code from the CLI. Fix: honour `task.timeoutMs` in the executor (or pass a max
to `runEvalSuite`) and cover it with a hanging executor test.

#### M5. The CLI test file never exercises the `run` execution path

All 15 tests are validation or pure-file paths
(`src/cli/subcommands/__tests__/eval.test.ts:108-293`). v8 coverage for
`eval.ts` measured on this test file alone: **77.57% statements, 68.93%
branches, 86.36% functions, 79.72% lines**. Uncovered statement lines include
`eval.ts:249-294` - the executor import, `runEvalSuite`, gate extras, `--out`,
`--trajectories` and the exit code - plus `:219`, `:229-234`, `:239-244`,
`:154`, `:114-123`, `:308`, `:337`, `:360`.

Not covered anywhere: `--out` JSON and `.md`, `--trajectories`, gate-on-run
exit 1 and extras round-trip, `--model`/`-m`, budget stop, `report --json` on a
bare report, the cost-based gate via CLI, duplicate-id gate errors, and the
`--json` rejection on `run`/`gate`. The test named "reports a suite-loading
failure without importing the executor" (`eval.test.ts:150-153`) asserts
neither the import nor its absence - it only checks exit 1 and `EVAL_ERROR`.

Fix: `vi.mock('../../eval/executors/agent-loop.js')` with a scripted executor
and test the whole `run` body. An empty suite keeps it cheap (no provider
needed); a 1-task scripted suite covers pass/fail and gate extras.

#### M6. (Adjacent) The executor counts `max_turns`, `max_tokens`, `aborted` and `loop` as passes

`agent-loop.ts:177` sets `ok = failure === undefined && stopReason !== 'error'`,
but `StopReason` also includes `max_turns`, `max_tokens`, `aborted` and `loop`
(`src/kernel/types.ts:48-56`). A truncated run is reported as a pass, so the
report and the gate cannot distinguish a completed task from a cut-off one.
Fix: define the success set (`end_turn`, `tool_use`, `stop_sequence`), mark the
rest failed with the stop reason, and test with a scripted provider. Flagged
for the executor reviewer; listed here because it changes what `run` reports.

### Low

| ID | Finding | Evidence | Suggestion |
| --- | --- | --- | --- |
| L1 | `--json` is advertised in the shared Options block but rejected by `run` and `gate` | `eval.ts:57` vs `:216`, `:302`; `dirgha eval gate a b --json` → `unknown option: --json`, exit 2 (verified) | Scope the help line per command, or accept `--json` for `gate` |
| L2 | Negative flag values are parsed as short flags | `flags.ts:61-67`, `:75-81`: `--budget-usd -1` → `unknown option: --1`; `--budget-usd=-1` gives the intended message (verified) | Accept a leading `-` for known numeric flags, or document `=` |
| L3 | `lift` is printed unrounded while reason numbers are rounded | `eval.ts:160` vs `gate.ts:82-85`; observed `lift: 33.333333333333336pp` | Reuse the same rounding helper |
| L4 | `--trajectories` is always treated as a directory | `eval.ts:288-291`: passing a file path creates a directory with that name and writes `trajectories.jsonl` inside | Validate that it is a directory, or accept a file path |
| L5 | `--out` format is decided by lowercase `.md` only, and empty values are accepted | `reporter.ts:96-100`; help promises `.json or .md` (`eval.ts:52`); `.MD`/`.txt` silently write JSON; `--out=` resolves to cwd and fails only after the run (`eval.ts:77-82`, `:277-279`) | Case-insensitive suffix check; reject empty values up front |
| L6 | `gate` output shows no suite names and does not warn when the two reports come from different suites | `eval.ts:316-326`; `gate.ts` has no suite field, while `report-diff.ts:49-50` surfaces both | Print both suite names, or fail/warn on mismatch |
| L7 | Report validation is shallow | `eval.ts:130-134` checks only `suite` and `results`; `EVAL_REPORT_SCHEMA` exists (`schema.ts:182`) but is unused; a result without `taskId` becomes an `undefined` key treated as failure | Validate with the schema, or at least require `taskId: string` and `ok: boolean` per result |
| L8 | `totalCost` silently drops results without usage | `eval.ts:150-155`; a partially-instrumented report understates cost and can pass the `rsi` cost criterion (`gate.ts:140-154`) | Return `undefined` if any result lacks usage, or document the partial sum |
| L9 | Markdown table rows are not escaped | `reporter.ts:77-79`: a reason containing `\|` or a newline breaks the table (verified with a crafted report) | Escape `\|` and newlines |
| L10 | Usage errors carry no command name or usage hint | `eval.ts:398-401` prints only `error.message` | Prefix with `eval <command>:` and/or print the synopsis |
| L11 | `run --gate rsi` silently skips the cost criterion | `eval.ts:269-272` supplies no costs; `gate.ts:140-154` only applies the cost check when both costs are finite | Say so in the help, or derive a cost baseline |
| L12 | `replay` accepts duplicate task ids and emits a report `gate` then rejects | `eval.ts:178-209`; `gate.ts:71-80`; spine policy is throw-on-duplicate (`types.ts:61-72`) | Apply the same duplicate policy in replay |
| L13 | Stale API signature in the docs | `docs/eval-harness.md:32` shows `runEvalSuite(tasks, execute, budget?, signal?)`; the function takes one options object (`runner.ts:57`) | Update the diagram |
| L14 | `gate` exits 1 for both a failed gate and a runtime error | `eval.ts:326`, `:398-404` | Use a distinct code (e.g. 3) for runtime errors, or document the stderr contract |
| L15 | `--budget-usd 0` is accepted and runs zero tasks, exit 0 | `eval.ts:227-235`; budget is exhausted at `>=` (`budget.ts:132-134`) | Reject 0, or document that 0 means "run nothing" |
| L16 | Test assertions read stderr accumulated across invocations | `eval.test.ts:29-35`, `:122-148`: the `--bogus` assertion would still pass if the second invocation wrote nothing because the first message is still in the buffer | Clear the spies between invocations, or assert on the last call |

## Must fix before 2.1.12

1. **H1** - honour `expectedArtifact`/`acceptCommand`/`timeoutMs` in `run`, or
   reject such suites. The shipped smoke suite depends on them.
2. **H2** - make `npm run eval:smoke` satisfiable (`smoke.minTotal` ≤ 5, or a
   larger suite) and document the floor.
3. **M1** - delete `replayReport`; call `replayTrajectories`.
4. **M5** - add the mocked-executor tests for the `run` body; they are what
   would have caught H1, M2, M3 and M4.
5. **M3** - SIGINT → `signal` plus partial report/trajectory persistence.
6. **M4** - enforce per-task timeouts.

Adjacent, route to the executor reviewer: **M6**.

## Verified good

- **Lazy import weight.** The doc claim (`eval.ts:13-15`) holds. Bundling
  `eval.ts` with esbuild (`splitting: true`) yields a 41 KB entry with 12 local
  static inputs (`flags`, `eval/{budget,fingerprint,gate,policy-presets,redact,reporter,runner,stats,suite,trajectory-io}`)
  and no `src/kernel`, `src/providers` or `src/tools` input. `agent-loop`
  (436 KB) and `cli/config` are separate dynamic chunks, so `gate`, `report`
  and `replay` never load the kernel/provider graph.
- **Exit codes.** Usage/unknown command → 2, runtime → 1, failed gate → 1,
  success → 0. Manually verified: `eval` → 0, `eval bogus` → 2,
  `eval run missing` → 1, gate FAIL → 1; gate PASS → 0 is test-covered
  (`eval.test.ts:155-164`).
- **Path handling.** Every user path is resolved against `ctx.cwd`
  (`eval.ts:238`, `:313-314`, `:339`, `:362`), and both writers create parent
  directories (`reporter.ts:95`, `trajectory-io.ts:29`).
- **Gate round-trip.** `run --gate --out` writes `{ report, extras }` and
  `gate` reads it back (`eval.ts:106-128`). Verified with an empty suite:
  gate FAIL (`too few tasks: 0 < 10`), exit 1, wrapper written.
- **Untrusted input.** Trajectory lines are validated with line numbers
  (`trajectory-io.ts:37-59`) and trajectory fields with path-like errors
  (`trajectory.ts:113-144`).
- **Help text.** `dirgha eval --help`, `dirgha eval` and `dirgha eval run --help`
  all print the same scoped help and exit 0; `help-text.ts:38` lists eval at
  the top level.
- **Tests.** `src/cli/subcommands/__tests__/eval.test.ts` 15/15 pass;
  `replay`, `gate`, `policy-presets` and `reporter` tests 67/67 pass.

## Evidence

```
npx vitest run src/cli/subcommands/__tests__/eval.test.ts --config vitest.offline.config.ts
  → Test Files 1 passed, Tests 15 passed (1.01s)

npx vitest run src/eval/__tests__/{replay,gate,policy-presets,reporter}.test.ts --config vitest.offline.config.ts
  → Test Files 4 passed, Tests 67 passed (1.06s)

coverage (eval.ts, CLI test only): 77.57% stmts / 68.93% branches / 86.36% funcs / 79.72% lines

esbuild metafile (splitting): entry 41,021 B / 12 local inputs / 0 heavy;
  agent-loop chunk 436,221 B; config chunk separate

manual: eval run with bogus model → 1/1 fail, exit 0
manual: eval gate on a perfect 5/5 report --preset smoke → FAIL "too few tasks: 5 < 10", exit 1
manual: eval gate --json → "unknown option: --json", exit 2
manual: eval run --budget-usd -1 → "unknown option: --1", exit 2
manual: eval replay on an unfinalized record with reason "all checks passed"
  → { ok: false, reason: "all checks passed" } (library: UNFINALIZED_REASON)
```
