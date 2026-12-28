# External solvers and parameter sweeps

<!-- evidence: packages/lab-drivers/tests/solver.test.ts -->

CFD, FEA and SPICE class tools are **installed binaries invoked as external
processes**. The lab stack never links solver code, so no GPL solver source or
library enters the dependency graph (ADR-R3). The adapter boundary is unchanged:
a solver adapter is a `LabDriverAdapter`, which means it works with
`WorkcellRegistry`, the conformance kit and driver certification like any other
driver.

## Adapter contract

`ExternalSolverDriver` (`@dirgha/lab-drivers`) implements the external-process
solver contract:

| Piece | Behaviour |
| --- | --- |
| Case template directory | Every regular file in the template is rendered with `{{parameter}}` placeholders and written into a fresh work directory. Nested directories are refused. |
| Parameter substitution | Only finite numbers are accepted. An undeclared or leftover token fails the run with `CASE_TEMPLATE_INVALID`, so a case can never silently keep a placeholder. |
| argv builder | `argv_builder(context)` returns the argument vector; ngspice uses `<binary> -b -o <log> <netlist>`, the generic adapter appends the entry file to its base args. |
| Declared output parser | Only files listed in `outputs` are read back. Rows are numeric columns; each output yields one metric through `last`, `max`, `min` or `mean`. |
| Timeout | Per-run process timeout; the child is killed and the run fails with `SOLVER_TIMEOUT`. No metric is parsed from a killed process. |
| Missing binary | `SOLVER_NOT_INSTALLED` with the probed command name. The run reports no metrics and no artifacts. |

Runtime failures are returned as `SolverRunResult` values with `ok: false` and
an error code (`SOLVER_NOT_INSTALLED`, `SOLVER_TIMEOUT`, `SOLVER_FAILED`,
`SOLVER_OUTPUT_MISSING`, `SOLVER_OUTPUT_INVALID`, `CASE_TEMPLATE_INVALID`,
`CASE_DIR_NOT_EMPTY`, `INVALID_CASE_PARAMETERS`). Failed runs always carry an
empty `metrics` object.

The process seam is injectable (`SolverRunner`), so tests run without a solver
installed, and `probeNgspice()` reports honestly whether a real `ngspice` binary
answers `--version`.

## ngspice

```ts
import { createNgspiceSolver } from "@dirgha/lab-drivers";

const solver = createNgspiceSolver({
  template_dir: "examples/lab-solver-sweep/case",
  entry_file: "divider.cir",
  outputs: [{ file: "divider.csv", metric: "v_out", aggregate: "last" }],
});
const result = await solver.run({ case_id: "run-001", work_dir: "out/run-001/case", parameters: { r1_ohms: 2200, r2_ohms: 3300, vin: 1 } });
```

The netlist writes its result with a `wrdata <file> v(<node>)` directive inside
a `.control` block; that CSV is the declared output. When `ngspice` is not
installed, `probeNgspice()` returns `available: false` and runs fail closed.

## Sweep CLI

`dirgha lab sweep --spec sweep.json` compiles a parameter grid, runs it through a
bounded worker pool and writes signed evidence plus a summary.

```bash
dirgha lab sweep --spec examples/lab-solver-sweep/sweep.json \
  --private-key ~/.dirgha/sweep-signing.pem --key-id lab-2026
```

Spec fields (`schema: "dirgha.lab.sweep-spec/1"`):

| Field | Meaning |
| --- | --- |
| `sweep_id` | Path-safe sweep id; also the evidence `campaign_id`. |
| `solver.kind` | `ngspice` (batch argv layout) or `external` (argv = `args` + entry file). |
| `solver.command`, `solver.args` | Binary and base argv. Path-like values resolve against the spec directory. |
| `solver.case_template`, `solver.entry_file` | Template directory and case input, resolved against the spec directory. |
| `solver.outputs[]` | Declared output files, metric names and aggregates. |
| `grid` | Map of parameter name to the list of values to try; the cartesian product in sorted parameter order is the run list. |
| `objective` | Metric to watch and `maximize`/`minimize`; must name a declared metric. |
| `budget` | `max_runs` (hard), optional `max_wall_clock_s` and `concurrency` (1-8, default 2). |
| `output_dir` | Where runs, evidence, summary and plot are written; defaults to `sweeps/<sweep_id>`. |

Budget rules are enforced before the first process starts: a grid larger than
`max_runs` is refused with `SWEEP_BUDGET_EXCEEDED`. The wall clock is checked
before each run starts; runs that never started are listed as `skipped` with
`stopped_reason: "budget_wallclock"` instead of being reported as results.

## Outputs

Each run writes `runs/<run_id>/case/` (the materialized case) and
`runs/<run_id>/evidence.json`: a campaign evidence bundle with the case input
hashes, the parsed output hashes, the metric values and a sealed receipt. Bundles
are signed with the same `CampaignEvidence` path as the rest of the lab stack
(Ed25519 by default; `--allow-unsigned` produces development-only evidence and
says so). Every bundle is re-verified through `verifyCampaignBundle` before the
sweep writes its summary.

`summary.json` records the solver (kind, command and probed version), the
budget, every run's parameters, metrics, evidence file and verification result,
and the best successful run. `sweep.svg` is a plain SVG plot of the objective
metric against the varying parameter, grouped by the other parameters. Both are
deterministic for a deterministic solver: no chart dependency is added.

Metrics come only from run output files. A failed or skipped run has a `null`
value, contributes nothing to `best`, and makes the CLI exit non-zero.
