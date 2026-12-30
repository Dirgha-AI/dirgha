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

## Re-measurement (25 Dec 2026, dock device)

The hosted-gate launch (release binary under `xvfb-run`, stdio stub sidecar,
`LIBGL_ALWAYS_SOFTWARE=1`, `WEBKIT_DISABLE_DMABUF_RENDERER=1`) was re-measured
on the dock device (Debian 13, webkit2gtk 2.54.5, 4 vCPU, no `/dev/dri`):

| Run | Total | dirgha-desktop | WebKitWebProcess | WebKitNetworkProcess |
|---|---|---|---|---|
| Before (same harness, no GL change) | 235.1 MB | 92.5 MB | 119.7 MB | 22.9 MB |
| After, run 1 | 202.5 MB | 62.6 MB | 116.9 MB | 23.1 MB |
| After, run 2 | 194.2 MB | 63.6 MB | 107.3 MB | 23.3 MB |
| After, run 3 | 193.9 MB | 63.6 MB | 107.1 MB | 23.2 MB |
| After, run 4 | 197.2 MB | 63.7 MB | 110.3 MB | 23.2 MB |
| After, run 5 (version-gated build) | 207.3 MB | 63.6 MB | 120.3 MB | 23.5 MB |

After range: **193.9–207.3 MB** (median 197.2 MB), a 27.8–41.2 MB reduction on
the same harness. The change is in `desktop/src-tauri/src/lib.rs`: on Linux X11
hosts with no DRM render node (`/dev/dri/renderD*`) and no Wayland session,
`apply_linux_memory_env_defaults()` sets `GDK_GL=disable` (unless the user
already set it) and then, by WebKitGTK version:

- **WebKitGTK 2.54+** (the dock device runs 2.54.5): also sets
  `__EGL_VENDOR_LIBRARY_FILENAMES=/dev/null`, so GTK's GLX probe and WebKit's
  EGL probe fail fast and the UI process takes the software path without
  loading Mesa's llvmpipe and LLVM (~37 MB RSS in `dirgha-desktop`).
- **WebKitGTK 2.52** (Ubuntu 26.04, the hosted runner): keeps EGL available
  and sets `WEBKIT_DISABLE_COMPOSITING_MODE=1` instead, because 2.52 aborts the
  web process when EGL is unavailable (`Could not create default EGL display`).

Hosts with a GPU render node and Wayland sessions keep GL.

Full tree with the Python app server (source virtualenv, `python -m app_server`,
same launch, empty stub workspace): **286.6 MB** — dirgha-desktop 61.6 MB,
WebKitWebProcess 105.0 MB, WebKitNetworkProcess 22.8 MB, sidecar 97.2 MB. The
sidecar is the largest single process; it loads the vendored upstream runtime
at startup. The full-session idle target (≤250 MB) is therefore **not met** on
this device, and the active model session (520–576 MB baseline) was not
re-measured here (no model session in the sandbox). The hosted-gate number
(stub sidecar excluded, software rendering) is below 250 MB on this device;
the 21 Dec host baseline (471 MB idle / 520–576 MB active) was not
re-measured, so the recorded ceilings stay at 471/576 MB.

## How to run

Headless, straight from a built checkout (this is what CI runs — it launches
the release binary under `xvfb-run` with the stdio stub sidecar, waits for the
window, then applies the ratchet):

```sh
cd desktop
node scripts/run-memory-gate.mjs --state idle --json
node scripts/run-memory-gate.mjs --self-test   # wiring only, no display needed
```

On a Linux host with the desktop already running:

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

The 25 Dec re-measurement moved the hosted-gate idle number below 250 MB on the
dock device (193.9–207.3 MB) while the full tree with the Python sidecar is
286.6 MB; the full-session target stays unmet and the ceilings stay the 21 Dec
desktop-session measurements until that host is re-measured.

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

Both are well below the 21 Dec full-session measurements (~471 MB idle,
~520–576 MB active), so they are targets for the lean-desktop effort, not a
pass/fail claim about the current build. The 25 Dec hosted-gate measurement
(stub sidecar excluded, software rendering) is below the idle target on the
dock device (193.9–207.3 MB), but the full tree with the Python sidecar is
286.6 MB there. The ratchet above deliberately does **not** enforce the
targets: it only stops regressions past the current baseline.

## CI wiring

`.github/workflows/desktop-memory.yml` runs the ratchet on a hosted
`ubuntu-latest` runner (pull requests touching `desktop/**`, pushes to `main`,
the nightly schedule at 03:15 UTC, and manual dispatch):

1. Build the release binary the way the Linux native smoke does — Node 24,
   Rust stable, the Tauri Linux system packages, `npm run build:web`,
   `node scripts/prepare-sidecar.mjs`, `npm run tauri -- build --no-bundle`.
   No installer is bundled.
2. Launch it under `xvfb-run` with the deterministic stdio stub as the
   app-server sidecar (`DIRGHA_APP_SERVER_PATH` → a wrapper around
   `e2e/nativeHarness.ts --stub`), the same launch
   `desktop/scripts/run-native-e2e.mjs` uses for the Linux launch-to-receipt
   smoke. `desktop/scripts/run-memory-gate.mjs` waits until the window
   (`dirgha-desktop` + `WebKitWebProcess`) and the stub sidecar are both up,
   settles for a few seconds, and samples the tree until the process count is
   stable.
3. Run the ratchet against that live tree:

   ```sh
   node scripts/check-memory-budget.mjs check --state idle --json \
     --require-measurement --out memory-report.json
   ```

   `--require-measurement` stays: a launch that produced nothing measurable
   exits 2 instead of passing as SKIP.
4. Write the report into the job summary and upload
   `desktop/test-results/memory/**` (launch report, memory report, per-sample
   log, desktop log) as `desktop-memory-report`.

`--state active` is manual-dispatch only: the gate cannot tell whether a model
is loaded, so the caller asserts the state. The pure evaluation logic is also
tested on hosted runners in the `desktop` job of `.github/workflows/ci-heavy.yml`
(`npm run test:memory-gate`), and the launch glue self-tests with
`node desktop/scripts/run-memory-gate.mjs --self-test` (no display needed).

### What the hosted measurement is, and is not

The recorded ceilings (471 MB idle, 576 MB active) are from a full desktop
session on a Linux host with the Python app server. The hosted job measures a
different tree, so its number is a **floor on top of that baseline**, not a
replay of it:

- The app-server is the Node stdio stub, not the Python sidecar.
  `desktop/scripts/measure-memory.mjs` classifies `dirgha-desktop`,
  `WebKitWebProcess` and `WebKitNetworkProcess`; the stub (a `node` process)
  is not in the total, so a Python-sidecar session reports roughly 60–90 MB
  more than the same tree would on the runner.
- `xvfb-run` with `LIBGL_ALWAYS_SOFTWARE=1` is not a GPU-backed session:
  compositor and buffer costs move, in either direction.
- A hosted runner is not the machine the baseline was recorded on.

The gate therefore stops regressions in the desktop and WebKit processes it
can see, on a fixed runner image. It does not certify the lean targets, and a
hosted number is not evidence that a desktop session on a user machine fits the
ceiling. When the hosted number moves outside the recorded band, record it
beside the baseline (`measured_range_mb`, `ceiling_basis`, and this file)
rather than raising the ceiling on its own.
