# Offline eval regression gate

`scripts/run-eval-ci.mjs` is the pull-request gate for the eval harness. It runs
the committed offline suites through the existing `runEvalSuite`, artifact
verifier, acceptance-command verifier, report diff and gate modules. The
`SUITES` table in the script pins seven suites and their sizes:

| Suite | Tasks |
| --- | --- |
| `regression-smoke` | 11 |
| `governed-workflows` | 12 |
| `skill-learn` | 8 |
| `security-plane` | 13 |
| `redteam-gate` | 9 |
| `memory-poisoning` | 8 |
| `gateway-injection` | 11 |

That is 72 cases total. `--suite <path|name>` runs one of them by repo path,
file name or pinned suite name, for example
`node scripts/run-eval-ci.mjs --suite governed-workflows` or
`node scripts/run-eval-ci.mjs --suite datasets/eval/governed-workflows.json`;
a manifest outside `SUITES` is accepted but gated with `minTotal: 1`, so it is
only useful for experimentation. The eval workflow runs on every pull request
and on manual dispatch.

The executor is a deterministic fixture, not a model. For each task it copies
`datasets/eval/fixtures/<suite>/good/<task-id>/` into a sandbox, checks the
task's expected artifact and runs its local acceptance commands, and reports
zero tokens and zero cost. No provider, model endpoint, dataset download or
other network call is part of the gate.

## What is gated

The runner executes the suite as follows:

1. A **good baseline** that must pass every task.
2. A **candidate** selected by `--fixture good|regressed`. The normal `good`
   path reuses the green baseline as its candidate so CI only pays for one
   suite execution; `regressed` overlays
   `datasets/eval/fixtures/<suite>/regressed/<task-id>/` and runs a second,
   seeded candidate for the failure-proof test.

It compares the two reports with the harness's `compareReports` function.
Each suite is scored against its own pinned thresholds from `SUITES`:
`minTotal` equals the committed suite size and `maxRegressionPp` is `0`. The
gate fails when:

- the good baseline is not fully green;
- either run stops early or does not produce every task result;
- any baseline-passing task fails in the candidate;
- the paired task count falls below the suite floor (a dropped case);
- the candidate shows an unexpected pass (a fixture no longer exercises its
  case);
- the candidate pass rate falls below the baseline.

The JSON report records per-suite scores, thresholds, gate reasons, the git
commit and seed, the runtime limits, and a `runHash` over the verdicts
(durations and sandbox paths excluded), so two runs with the same seed and
fixtures produce the same hash. A report is written before a regression exit,
so CI can upload it as an artifact.

Every suite ships a planted regression under its `regressed/` overlay, so
`--fixture regressed` must reject all seven suites. The black-box test asserts
exit code `1` and the named case per suite, proving the gate rejects a seeded
regression through real command verification.

## Run locally

Node 22 or newer (CI uses Node 24) and a built `dist/` are required:

```bash
npm ci
npm run build
node scripts/run-eval-ci.mjs
node scripts/run-eval-ci.mjs --suite governed-workflows
node scripts/run-eval-ci.mjs --suite datasets/eval/governed-workflows.json
node --test scripts/__tests__/run-eval-ci.test.mjs
```

Acceptance commands run with a minimal environment plus
`DIRGHA_EVAL_REPO_ROOT` (the repository root). A check can import the shipped
modules from `dist/` through it, which is how the memory-poisoning and
gateway-injection suites re-derive behaviour instead of testing a copy; a
check must fail closed when the variable is absent.

The default report path is `eval-ci-report/report.json`. To reproduce the red
case manually:

```bash
node scripts/run-eval-ci.mjs --fixture regressed --out eval-ci-report/regressed.json
# Expected exit code: 1
```

To refresh the committed evidence:

```bash
node scripts/run-eval-ci.mjs --seed 0 --evidence docs/validation/evidence/eval-gate.json
```

Other options:

```text
--suite <path|name> Run one suite by path or pinned name (default: every suite in SUITES)
--out <path>        JSON run artifact (default: eval-ci-report/report.json)
--evidence <path>   Also write the same artifact here
--fixture <name>    good | regressed (default: good)
--seed <n>          Replay seed recorded in the artifact (default: 0)
```

Exit codes are `0` for pass, `1` for a failed gate or runtime error, and `2`
for invalid CLI usage. Runtime errors fail closed.

## Add a case

1. Add a task to the suite manifest with a unique id and at least one
   `expectedArtifact` or `acceptCommand` check. Keep it self-contained and
   offline; acceptance commands are trusted repository code.
2. Add the deterministic file output for that task id under
   `datasets/eval/fixtures/<suite>/good/<task-id>/`. A task with no fixture
   output fails closed rather than being skipped.
3. Keep the output compatible with the task's artifact markers/exclusions and
   make the acceptance command pass for the good fixture.
4. Raise the suite's `minTotal` in `SUITES` to the new suite size. The floor is
   pinned to the committed size, so forgetting this step leaves the new case
   unguarded.
5. Add a `regressed/<task-id>/` overlay if the suite's planted regression
   should cover the new case, and update the test's expected case id.
6. Run the focused tests and the good gate.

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
| Suite executions per gate | 1 per suite for `good`; 2 per suite for `regressed` |
| Model calls | 0 |
| Tokens and cost | 0 |

The eval workflow has a 20-minute job timeout. Dependency installation and the
TypeScript build use the normal package registry; the eval step itself is
offline. Sandboxes are removed after each task, and only the redacted JSON
report is retained as an artifact.

## Why this is not a benchmark claim

This gate measures whether the eval harness can execute the committed
deterministic suites offline and reject a known regression. The fixture
outputs are authored by the repository, the workload is not representative,
and no model is run. A passing report therefore says nothing about model
quality, benchmark score, capability lift or production performance. It is a
regression check for the harness and CI wiring.

Product/model eval coverage remains pending: running the kernel agent against
a real provider, measuring quality over a representative corpus, and
publishing benchmark results require a separate approved evaluation. This gate
must not be cited as evidence for those claims.
