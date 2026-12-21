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

## Budget targets

- **Idle: ≤ 250 MB** total
- **Active model session: ≤ 350 MB** total

Both are well below today's measurements (~471 MB idle, ~520–576 MB active), so
they are targets for the lean-desktop effort, not a pass/fail claim about the
current build.

## CI wiring (intended, not yet wired)

The gate is **not** wired into CI yet. The intended shape, once a CI runner can
launch the desktop (Linux + software rendering or a virtual display):

1. Launch the packaged desktop and the sidecar; wait for idle (no model loaded).
2. `node desktop/scripts/measure-memory.mjs --budget-idle-mb 250 --json --out ...`
3. Load a model, wait for the active state, re-run with
   `--budget-active-mb 350 --json --out ...`.
4. Fail the job on exit code 1; attach the JSON reports as artifacts.
5. Exit code 2 (nothing measured) must also fail the job — a harness that
   silently measured nothing proves nothing.

Until steps 1–5 exist somewhere real, treat this directory as evidence and a
target, not an enforced gate.
