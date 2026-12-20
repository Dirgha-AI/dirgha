# src/savvy — Savvy computer-use surface bridge

Purpose: one typed contract that the CLI (`dirgha computer`, `/computer`),
the desktop panels and the mobile view use to drive the external Savvy
computer-use engine. Surfaces never spawn processes or call the network
directly.

Entry points:
- `bridge.ts` — facade: `createSavvyClient()` picks an adapter, exports the
  unavailable client and re-exports the contract.
- `contract.ts` — `SavvyTaskClient` (`health`, `capabilities`, `startTask`,
  `pause`, `stop`, `inject`, `respond`, `status`, `events`, `screenshots`),
  response parsers, `SavvyBridgeError`, `MUTATING_SAVVY_OPERATIONS`.
- `approval.ts` — wraps a client so mutating operations require approval
  through the existing approval bus (`src/safety/approval-bus.ts`).
- `redact.ts` — secret redaction for event logs.
- `processAdapter.ts` — argv-only CLI adapter (`spawn` with `shell: false`).
- `httpAdapter.ts` — loopback-only local HTTP adapter.
- `fakeAdapter.ts` — in-memory client for tests/offline demos.

Invariants:
- Fail closed: every failure is a `SavvyBridgeError` with a code and reason;
  unknown response shapes throw `invalid_response`.
- HTTP endpoints must be loopback unless `allowNonLocalEndpoints` is
  explicitly true; URL credentials are refused.
- `startTask`, `inject` and approving (`respond` with `approve`) need an
  approval decision; `pause`, `stop`, `respond` with `deny` and all reads
  never prompt.
- Event logs are redacted by every adapter before reaching a surface.
- No real engine runs in tests; use `createFakeSavvyClient` or injected
  runners/fetch.

Test command:
`npx vitest run src/savvy --config vitest.offline.config.ts`
