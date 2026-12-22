# Desktop memory evidence — perf lane

Baseline memory measurements of the Dirgha Desktop process tree, taken on the
Linux machine-mail host with `desktop/scripts/measure-memory.mjs`.

## Measured baseline (this session, 21 Dec 2026)

**Idle session — ~471 MB total:**

| Process | Pss/RSS |
|---|---|
| WebKitWebProcess | 188 MB |
| dirgha-desktop | 148 MB |
| deepcode-app-server (sidecar) | 86 MB |
| WebKitNetworkProcess | 49 MB |

**Active model session — ~520–576 MB total:**

| Process | Pss/RSS |
|---|---|
| WebKitWebProcess | 225–248 MB |
| dirgha-desktop | 150–167 MB |
| deepcode-app-server (sidecar) | 105–112 MB |
| WebKitNetworkProcess | 39–49 MB |

**Idle CPU: ~0%** (the tree is memory-bound, not CPU-bound).

Notes on honesty: these are single-session numbers from one host, not a
statistical baseline. Totals are the sum of per-process Pss (RSS where Pss was
unavailable), so shared pages are not double-counted, but no single number here
is a guaranteed upper or lower bound across machines, WebKit versions or model
sizes.

## How to run

On a Linux host with the desktop running:

```sh
node desktop/scripts/measure-memory.mjs
node desktop/scripts/measure-memory.mjs --json
node desktop/scripts/measure-memory.mjs --out desktop/evidence/perf/memory-$(date -u +%Y%m%dT%H%M%SZ).json
node desktop/scripts/measure-memory.mjs --budget-idle-mb 250
```

Explicit PIDs (when you already know the tree, e.g. from `pgrep`):

```sh
node desktop/scripts/measure-memory.mjs --pids 1234,1235,1236
```

Self-test (works on any OS, spawns and measures a tiny node child):

```sh
node desktop/scripts/measure-memory.mjs --self-test   # exit 0 when it can measure
```

Exit codes: `0` within budget / no budget given, `1` budget exceeded,
`2` no matching processes (or usage error). The script reports which per-process
number came from `smaps_rollup` Pss and which fell back to VmRSS — fallbacks are
labelled, never silently mixed into a clean total.

## Budget ratchet

`desktop/evidence/perf/memory-budget.json` records, per state, the **current
measured cost as the fail line** and the lean target as a separate field:

| State | Ceiling (fail line) | Target | Target met? |
|---|---|---|---|
| idle | 471 MB | ≤ 250 MB | **no** |
| active | 576 MB (top of 520–576) | ≤ 350 MB | **no** |

The gate warns when a fresh measurement exceeds the ceiling by more than 5%
and fails above 10% (the same bands as the bundle-size gate). The ceiling is a
ratchet, not a goal: it must be lowered in a reviewed change when memory
improves, and never raised without fresh evidence committed beside it.

```sh
# Measure now (desktop must be running) and compare against the budget:
node desktop/scripts/check-memory-budget.mjs check --state idle
node desktop/scripts/check-memory-budget.mjs check --state active --json

# Evaluate a saved report instead of measuring live:
node desktop/scripts/check-memory-budget.mjs check --input memory-report.json

# Pure logic tests (no desktop needed):
node --test desktop/scripts/memory-budget.check.mjs   # or: npm --prefix desktop run test:memory-gate
```

Exit codes: `0` pass / warn / skip, `1` regression or bad budget, `2` usage
error. With no measurable desktop process tree the check prints SKIP and exits
0 (same as the bundle gate); `--require-measurement` turns that skip into exit 2
so CI cannot silently prove nothing.

## Budget targets

- **Idle: ≤ 250 MB** total
- **Active model session: ≤ 350 MB** total

Both are well below today's measurements (~471 MB idle, ~520–576 MB active), so
they are targets for the lean-desktop effort, not a pass/fail claim about the
current build. The ratchet above deliberately does **not** enforce them: it only
stops regressions past the current baseline.

## CI wiring

`.github/workflows/desktop-memory.yml` runs the ratchet (manual dispatch, or
nightly when enabled):

- It targets a **self-hosted** Linux runner with the labels
  `self-hosted, linux, dirgha-desktop`; hosted runners cannot launch the
  desktop, so they never run this job.
- The nightly schedule is opt-in through the repository variable
  `DESKTOP_MEMORY_GATE=1`. Manual dispatch always attempts the run.
- The runner host must have the desktop (and sidecar) already running; the job
  does not launch or build it. It runs
  `node desktop/scripts/check-memory-budget.mjs check --state idle --json
  --require-measurement --out memory-report.json` and uploads the JSON report
  as an artifact.
- `--state active` is manual-dispatch only: the gate cannot tell whether a
  model is loaded, so the caller asserts the state.
- The pure evaluation logic is also tested on hosted runners in the `desktop`
  job of `.github/workflows/ci.yml` (`npm run test:memory-gate`).

A SKIP means nothing was measured and proves nothing; with
`--require-measurement` it fails instead. Until a self-hosted runner is
registered and the variable is set, this directory is evidence plus a ratchet
that only runs where it can measure, not an enforced target gate.
