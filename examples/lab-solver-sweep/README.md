# Solver sweep example

A complete parameter sweep over an external solver: a resistive divider case
template, a deterministic stub that stands in for ngspice, and a sweep spec.

No solver is required to run this. `fake-ngspice.mjs` answers `--version`,
accepts the ngspice batch invocation (`-o <log> <netlist>`) and writes the
declared `wrdata` CSV, so the whole adapter and sweep path runs offline. It is a
test double — its banner says so, and it never claims to be ngspice.

## Layout

| Path | Purpose |
| --- | --- |
| `case/divider.cir` | Case template. `{{vin}}`, `{{r1_ohms}}` and `{{r2_ohms}}` are substituted per run. |
| `fake-ngspice.mjs` | Deterministic stub binary, invoked through `node`. |
| `sweep.json` | Sweep spec: 3 x 2 grid, `max_runs` 6, two workers. |

## Run it

```bash
# One case through the adapter
npx vitest run --config vitest.offline.config.ts packages/lab-drivers/tests/solver.test.ts

# The sweep, signed with a local Ed25519 key
openssl genpkey -algorithm ed25519 -out sweep-key.pem
node bin/dirgha.mjs lab sweep --spec examples/lab-solver-sweep/sweep.json --private-key sweep-key.pem
```

Outputs land in `examples/lab-solver-sweep/out`: `summary.json`, `sweep.svg` and
one signed evidence bundle per run under `runs/<run_id>/evidence.json`.

## With a real ngspice

Delete `command` and `args` from `sweep.json`. `kind: "ngspice"` then runs the
installed `ngspice` binary with `-b -o ngspice.log divider.cir`. If ngspice is
absent the sweep fails closed with `SOLVER_NOT_INSTALLED`; it never reports the
stub's numbers as a real circuit result.
