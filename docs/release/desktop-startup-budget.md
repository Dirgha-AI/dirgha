# Desktop startup budget (W73)

Goal: make desktop startup measurable and eliminate the blank/janky first
paint while the runtime connects.

## What is measured

Three performance marks, recorded by `desktop/src/app/startupTiming.ts`
(pure helper, safe when `performance` is undefined):

| Mark | Set where | Meaning |
|---|---|---|
| `dirgha.startup.boot` | `desktop/src/App.tsx`, module scope | Earliest point the bundle runs. |
| `dirgha.startup.connect` | `App` mount effect | Runtime status work begins (`runtime.status()` subscription in the workspace controller). |
| `dirgha.startup.ready` | `App` effect, first `state.runtime.phase === "ready"` | The local App Server reports ready and the real shell renders. |

Durations derived from the marks: `boot → connect`, `connect → ready`,
`boot → ready`. Marks are idempotent per phase (first mark wins), so
StrictMode double effects and reconnects cannot move the boot → ready
window.

While the phase is `starting` (and no error is present), the workspace
renders `StartupSkeleton` — a busy, screen-reader-labelled placeholder with
the real shell's row structure (chrome row, thread header, conversation
viewport, composer) and no fake data. Error/offline states
(`stopped`/`crashed`, or any `state.error`) keep the real shell, so
`RuntimeNotice` stays visible exactly as before.

## Targets (until measured)

| Metric | Target |
|---|---|
| p50 boot → ready | < 1500 ms |
| p95 boot → ready | < 3000 ms |

Reference host: Linux (the numbers are meaningless without naming the
host). These are targets, not measurements — see status below.

## How to run

Unit level (this change):

```bash
cd desktop
npx vitest run src/app/startupTiming.test.ts src/features/shell/StartupSkeleton.test.tsx
npm run typecheck
```

Timing run on the reference Linux host, using the existing Playwright
harness (`desktop/e2e/web.spec.ts`, which spawns the local service and
reaches `ready`):

```bash
cd desktop
DIRGHA_STARTUP_TIMING_FILE=./startup-timing.json npx playwright test e2e/web.spec.ts --reporter=list
```

The harness run reaches `ready`. To record numbers, add a
`e2e/startup-timing.spec.ts` that, after `ready` is visible, evaluates
`performance.getEntriesByType("mark")` (or calls the app's
`serializeStartupTiming()`), summarizes the samples with
`summarizeStartupDurations()`, and writes the JSON to
`DIRGHA_STARTUP_TIMING_FILE`. That spec is not part of this change (its
path was out of scope); until it exists and has been run, no p50/p95
may be quoted.

## Current status

**Not measured.** No timing run has been recorded; therefore no latency
numbers are claimed. Budgets above are targets. Code and tests for the
marks, the skeleton, and the summariser are in this change; the measured
p50/p95 (or a statement that the targets were missed) is the follow-up.
