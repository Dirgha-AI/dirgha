# Offline eval regression gate

`scripts/run-eval-ci.mjs` is the pull-request gate for the eval harness. It runs
a committed offline suite (default `datasets/eval/regression-smoke.json`)
through the existing `runEvalSuite`, artifact verifier, acceptance-command
verifier, report diff and gate modules. `--suite` takes a manifest path or a
bare suite name resolved under `datasets/eval/` (`scripts/run-eval-ci.mjs:294-302`),
so `--suite governed-workflows` runs the four-task
`datasets/eval/governed-workflows.json` suite through the same gate offline
after the build. The workflow runs on every pull request and on manual dispatch.

The executor is a deterministic fixture, not a model. It writes known-local
files, runs the suite's local acceptance commands, and reports zero tokens and
zero cost. No provider, model endpoint, dataset download or other network call
is part of the gate.

## What is gated

The runner executes the suite as follows:

1. A **good baseline** that must pass every task.
2. A **candidate** selected by `--fixture good|regressed`. The normal `good`
   path reuses the green baseline as its candidate so CI only pays for one
   suite execution; `regressed` runs a second, seeded candidate for the
   failure-proof test.

It compares the two reports with the harness's `compareReports` function using
the `smoke` preset from `src/eval/policy-presets.ts`, with `maxRegressionPp`
tightened to `0` and `minTotal` lowered to the suite's task count when the suite
has fewer than five tasks (`minTotal = Math.min(5, tasks.length)`,
`scripts/run-eval-ci.mjs:324-332`). The gate fails when:

- the good baseline is not fully green;
- either run stops early or does not produce every task result;
- any baseline-passing task fails in the candidate;
- the paired task count falls below the suite floor;
- the candidate pass rate falls below the baseline.

The JSON report contains the full baseline and candidate reports, the harness
`diff`, the gate decision, and `caseDiffs` with each task's baseline/candidate
status and reason. A report is written before a regression exit, so CI can
upload it as an artifact.

The `regressed` fixture changes `config/agent.json`'s `maxTurns` from `4` to
`3`. The artifact substring check still passes; the task's acceptance command
fails. The black-box test asserts exit code `1` and the exact
`config-json` pass-to-fail diff, proving the gate rejects a seeded regression
through real command verification.

## Run locally

Node 24 and a built `dist/` are required:

```bash
npm ci
npm run build
node scripts/run-eval-ci.mjs
node scripts/run-eval-ci.mjs --suite governed-workflows
node --test scripts/__tests__/run-eval-ci.test.mjs
```

`--suite governed-workflows` resolves `datasets/eval/governed-workflows.json`
(four tasks) and runs it with deterministic fixture outputs, no model and no
network call; the suite itself is described in `docs/eval-harness.md`.

The default report path is `eval-ci-report/report.json`. To reproduce the red
case manually:

```bash
node scripts/run-eval-ci.mjs --fixture regressed --out eval-ci-report/regressed.json
# Expected exit code: 1
```

Other options:

```text
--suite <path|name>  Suite manifest path or suite name under datasets/eval
                     (default: datasets/eval/regression-smoke.json)
--out <path>         JSON report path (default: eval-ci-report/report.json)
--fixture <name>     good | regressed (default: good)
```

Exit codes are `0` for pass, `1` for a failed gate or runtime error, and `2` for
invalid CLI usage. Runtime errors fail closed.

## Add a case

1. Add a task to `datasets/eval/regression-smoke.json` with a unique id and at
   least one `expectedArtifact` or `acceptCommand` check. Keep it self-contained
   and offline; acceptance commands are trusted repository code.
2. Add the deterministic file output for that task id to `FIXTURE_FILES` in
   `scripts/run-eval-ci.mjs`. Unknown task ids fail closed rather than being
   skipped.
3. Keep the output compatible with the task's artifact markers/exclusions and
   make the acceptance command pass for the good fixture.
4. Run the focused tests and the good gate. The CI runner starts from the
   `smoke` preset in `src/eval/policy-presets.ts` and sets
   `minTotal = Math.min(5, tasks.length)` (`scripts/run-eval-ci.mjs:324-332`),
   so a smaller suite is gated on pairing and zero regressions rather than
   rejected for size, while `maxRegressionPp` stays pinned to `0`. Review that
   floor whenever the suite's minimum coverage changes
   (`docs/eval-harness.md`).

The test suite includes a network-denying preload for the good run. It blocks
Node HTTP, HTTPS, TCP, TLS, DNS, datagram and `fetch` calls and propagates the
same guard to acceptance-command child processes.

## Runtime and cost limits

| Limit | Value |
| --- | --- |
| Tasks per suite | 25 maximum; empty suites are rejected |
| Acceptance-command timeout | 15 seconds per task |
| Executor task timeout | 20 seconds per task |
| Suite wall budget | 120 seconds per run |
| Suite executions per gate | 1 for `good`; 2 for `regressed` |
| Model calls | 0 |
| Tokens and cost | 0 |

The workflow has a 15-minute job timeout. Dependency installation and the
TypeScript build use the normal package registry; the eval step itself is
offline. Sandboxes are removed after each task, and only the redacted JSON
report is retained as an artifact.

## Why this is not a benchmark claim

This gate measures whether the eval harness can execute a small, fixed smoke
suite offline and reject a known regression. The fixture outputs are authored
by the repository, the workload is not representative, and no model is run.
A passing report therefore says nothing about model quality, benchmark score,
capability lift or production performance. It is a regression check for the
harness and CI wiring.

Product/model eval coverage remains pending: running the kernel agent against a
real provider, measuring quality over a representative corpus, and publishing
benchmark results require a separate approved evaluation. This gate must not be
cited as evidence for those claims.
