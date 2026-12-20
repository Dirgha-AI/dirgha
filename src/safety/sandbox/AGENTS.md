# src/safety/sandbox — OS-sandbox adapters

Purpose: contain commands that spawning tools (shell, git, runner) execute.
Every adapter implements `SandboxAdapter` from `iface.ts` and receives an
argv-only command (`string[]`); none of them invoke a shell.

## Entry points

- `select.ts` — `selectSandbox()` picks an adapter. Env override: `DIRGHA_SANDBOX`
  (`noop|seatbelt|landlock|bwrap|windows|container`). Unknown names throw.
- `policy.ts` — mode (`off|auto|strict`) + network opt-in; **fail closed**: an
  enabled mode with no usable adapter refuses execution (never silent fallback).
- `profile.ts` — write profile (`read-only|workspace-write`) → `readOnlyPaths` /
  `writablePaths`. Adapters bind these; they do not re-derive them.
- `argv.ts` — `assertArgvOnly()` and `rejectShellWrappers()`; called before spawn.
- `container.ts` — container runtime tier (docker/podman). Opt-in only, needs
  `DIRGHA_SANDBOX_CONTAINER_RUNTIME` or a runtime on PATH plus an image; never
  auto-selected.
- `bwrap.ts` / `seatbelt.ts` / `landlock.ts` / `windows.ts` / `noop.ts` — native
  tiers; `windows.ts` and `landlock.ts` report unavailable and refuse `exec()`.
- `capabilities.ts` — per-tier capability matrix + honest `describe()`.

## Invariants

- Fail closed. Unknown tier/platform, missing facility, or no adapter ⇒ refuse
  with a reason; never run the command uncontained and never relabel a pass-through.
- argv only. A string command or `sh -c` / `cmd /c` / `pwsh -Command` wrapper is
  rejected (`ArgvContractError`).
- Process-level isolation shares the host kernel; it is not VM-grade. Say so.

## Tests

`npx vitest run src/safety/sandbox/__tests__ --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1`

Adapters are tested with injected probes/runners; nothing spawns a real sandbox.
