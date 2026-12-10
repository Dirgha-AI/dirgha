# CLI performance harness

Measures the **published artifact**, not the source tree, so the numbers answer "what does a customer
get", not "what does my dev branch do".

## Why this exists

`dirgha --version` on the author's host took 10.4 s (first call) and 9.8 s (warm) against a stale
global install of `1.33.24`, while the release under test was `2.1.9`. Two consequences:

1. Any run through a bare `dirgha` on `PATH` may be measuring a different binary than the release
   under test. Always pass `-CliPath` explicitly.
2. "Fast CLI" is currently false by an order of magnitude, and the cause is visible in source: eager
   imports in `src/cli/main.ts` and `src/subcommands/index.ts`.

## Usage

```powershell
pwsh -File bench/cli-bench.ps1 -CliPath "D:\Programs\Cache\temp\opencode\dirgha-bench\node_modules\@dirgha\code\bin\dirgha.mjs" -Runs 5 -Out "swarm/2026-12-10-gap-closure/perf/baseline-2.1.9.json"
```

`-CliPath` may point at `bin/dirgha.mjs`, the `.cmd` shim, or a repo-local build. The script records
the resolved path and the version string the binary reports, so a reader can tell exactly what was
measured.

## What it records, per run

| Field | Meaning |
|---|---|
| `wallMs` | process start to exit |
| `peakRssMb` | highest `WorkingSet64` sampled every 25 ms |
| `exitCode` | process exit status |
| `stdoutFirstLine` | proof it actually ran (e.g. the version string) |

## Workloads

| Workload | Command | What it isolates |
|---|---|---|
| `version` | `--version` | total startup cost, no feature work |
| `help` | `doctor --help` | startup + one subcommand's import graph |
| `demoHelp` | `demo --help` | startup + a different subcommand's import graph |

Deliberately excluded: anything that touches the network, the keychain, or writes outside the repo.
This harness must be safe to run on a laptop with no credentials and no policy profile.

## Method and honest labelling

- **Warm** = median of `-Runs` sequential invocations in the same OS session. Report the median and
  the full sample list; never only the median.
- **Cold** on Windows cannot be forced without clearing the OS file cache (admin, disruptive). We
  label the first invocation `firstRunInSession` and explicitly do **not** call it cold. A true cold
  number requires a clean VM or `dirgha-server` after a reboot.
- Every result carries host, CPU, RAM and the load average at the time, because this host runs other
  agents and the numbers move under load.
- A budget is met only if p95 across runs meets it; a single good run proves nothing.

## Known limits

- Sampling RSS every 25 ms misses short spikes; treat `peakRssMb` as a lower bound.
- Node's own startup (~40-60 ms) is inside every number and cannot be separated without a
  `node --cpu-prof` run, which this harness does not do.
- No comparison across machines is valid without both machines' full sample sets.
