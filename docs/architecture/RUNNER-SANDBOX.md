# Runner + Sandbox (UN7)

One execution contract for every place Dirgha runs work, plus a durable
runner that survives a crash. Code: `src/runner/`.

## One Runner interface

`Runner` (`src/runner/iface.ts`) is the adapter shape every execution
surface speaks:

- `submit(request)` — idempotent by `runKey`, returns `{runId, status, deduped}`
- `status(runId)` — run info (status, attempt, checkpoint seq, error)
- `stream(runId, {fromSeq})` — at-least-once events
- `cancel(runId)` / `close()`
- `capabilities()` — the descriptor consumers match a job against

Capability descriptor fields: `adapter`, `isolationTier`
(`none|process|sandbox`), `platform`, `streaming`, `cancel`, `durable`,
`fileMaterialization`, `worktreeMaterialization`, `snapshot`, `network`
(`deny|allow|policy`), `secrets`, `maxConcurrency`.

A submit may require capabilities (`requiredCapabilities`); a mismatch is
refused with `RunnerCapabilityError` before anything is journaled or run.

### Adapters

| Adapter | Isolation | Notes |
|---|---|---|
| `InProcessAdapter` | none (host) | Default; runs as the current user with the caller's env. |
| `SandboxAdapter` | existing `src/safety/sandbox` policy | Wraps the platform sandbox (`bwrap`/Seatbelt/Landlock/Windows) with the same fail-closed policy as shell/git: enabled policy + no real adapter = refuse, never host-fallback; network denied unless explicitly allowed; `strict` always denies. |
| future (microVM/remote) | not implemented | Descriptor must report honestly; required capabilities are refused rather than downgraded. |

## Durable runner

`DurableRunner` layers durability over one adapter:

- **Journal** (`journal.ts`): append-only records with a monotonic `seq`
  and `eventSeq`, validated on load. `JournalStore` is the persistence
  seam; `FileJournalStore` fsyncs every append (injectable `sync` hook),
  `MemoryJournalStore` is for tests/embedded use. Corruption fails
  closed; a torn trailing line from a crash is tolerated.
- **Resume**: `recover()` replays every run. Terminal runs are skipped,
  waiting runs re-arm their deadline, everything else resumes from the
  last durable checkpoint. Attempt numbers do not increase on resume; only
  a retry record advances them.
- **Idempotent submit**: the run id derives from the run key. Concurrent
  duplicates share one in-flight submit; later duplicates return the
  existing run with `deduped: true`.
- **Events**: persisted state transitions replay on every stream;
  recent output is kept in a bounded ring. Delivery is at-least-once;
  `dedupeRunnerEvents` dedupes on `runId:seq` on the consumer side.
- **Wait/signal**: `ctx.waitForSignal(name, {timeoutMs})` unwinds the
  attempt, journals the wait and frees the slot. `signal()` (idempotent by
  `signalKey`) or the deadline re-executes from checkpoint with the same
  attempt number.
- **Outbox**: `ctx.outbox(key, effect)` records intent → result. A
  completed key returns its stored result on replay; an interrupted key
  re-runs at-least-once, so the effect must dedupe by key.
- **Retries**: bounded by `maxAttempts` with
  `min(maxDelayMs, baseDelayMs * 2^(attempt-1))`. The delay is journaled,
  so a restart re-arms the remainder (0 = catch-up) and a backwards clock
  jump cannot stretch it.
- **Cancel**: cooperative through the AbortSignal; the terminal record is
  journaled once. Later cancels report `cancelled: false`.
- **Limits**: checkpoint seq cap and byte cap, output cap, per-attempt
  timeout that aborts the adapter without retrying a timed-out attempt,
  global and per-workspace concurrency, optional workspace cleanup.

## Materialization

`materializeFiles` writes files only inside the run workspace: absolute
paths, `..` escapes and symlinked ancestors that leave the root are
refused before the first write. `resolveWorktree` only accepts an existing
directory under an allowed root. Secret env values are never journaled
(keys are, values become `[redacted]`); a restart needs
`recover({ resolveRequest })` to re-supply them.

## Agent wiring

`DIRGHA_DURABLE_RUNNER=1` makes `createToolExecutor` lazily attach the
shared durable runner; the shell tool then submits the command and formats
its events. Default is off and the existing direct/sandbox paths are
unchanged. Journal and workspaces live under `<cwd>/.dirgha/runner`.

## DI1–DI9 status

The machine-readable table is `src/runner/di-gates.ts` (checked by
`di-gates.test.ts`).

| Gate | Status | Covered here | Remaining gap |
|---|---|---|---|
| DI1 wait/signal | covered | crash-while-waiting, signal resume, expiry, duplicate signal, attempt unchanged | approval UI is UN4 |
| DI2 outbox/idempotency | partial | submit dedupe, outbox replay, key result reuse | Postgres parity (not implemented) |
| DI3 scheduler | partial | capability match, per-workspace cap, priority | weighted fairness, preemption, starvation proof |
| DI4 RunStore | partial | store conformance (memory + file), monotonic journal | Postgres backend (not implemented), lease fencing |
| DI5 timers/deadlines | partial | timeout kill, durable retry, catch-up, clock skew | cron catch-up |
| DI6 sandbox v2 | partial | capability matrix, net deny default, fail-closed | seccomp, cgroups, Landlock/Windows |
| DI7 microVM/snapshot | documented gap | required snapshot is refused | no microVM tier |
| DI8 remote/browser/secrets | documented gap | path guards, secret redaction | providers, browser, secret broker, egress proxy |
| DI9 security suite | partial | FS escape, symlink, journal secret leak, cleanup | /proc, OOM/fork-bomb bounds, bwrap 0-bypass |

No gate is claimed complete beyond what its tests prove.
