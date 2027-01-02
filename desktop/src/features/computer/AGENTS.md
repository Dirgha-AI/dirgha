# desktop/src/features/computer — computer-use panels

Purpose: desktop surface for Savvy computer-use tasks, plus the adapter that
lets the D11 browser panel run on the Savvy bridge instead of the iframe.

Entry points:
- `ComputerUsePanel.tsx` — desktop-task panel (start, agent-control indicator,
  stop/take-over, approvals, event log, screenshots -> artifacts); renders at
  three widths via `computerLayout` (`narrow` <640, `medium` <1080, `wide`).
  When the engine is unavailable it renders `ComputerUseSetup.tsx`.
- `ComputerUseSetup.tsx` — one-step setup card (model profile, optional model
  server URL, Set up button, per-step report); calls `savvy/setup` through
  `savvySetup.ts` or shows the `dirgha computer setup` command when no
  runtime is attached.
- `savvySetup.ts` — `SavvySetupRunner` over `ClientRuntime` (`savvy/setup`),
  model profile options and defaults.
- `rpcSavvyClient.ts` — `SavvyTaskClient` over the app-server `savvy/task`
  RPC; every reply field is validated before it reaches the panel.
- `useComputerTask.ts` — hook over an injected `SavvyTaskClient`.
- `savvyBrowserAdapter.ts` — `SavvyBrowserBridge` implements the D11
  `BrowserBridge` (`../browser/browserBridge.ts`) on top of the client.
- `savvyClient.ts` — desktop mirror of `src/savvy/contract.ts`.
- `redact.ts` — defense-in-depth redaction at render time.
- `fakeSavvyClient.ts` — in-memory client for tests/offline demos.

Invariants:
- No real engine runs in tests; pass `FakeDesktopSavvyClient` or `null`.
- `client={null}` or unavailable health must render the honest unavailable
  state with actions disabled.
- Event text is redacted before rendering; screenshots carry base64 bytes.
- The browser panel keeps its `BrowserBridge` interface; when no client is
  attached the Inspector passes `undefined` and the iframe backend remains.

Test command (from repo root):
`cd desktop && node ../node_modules/vitest/vitest.mjs run src/features/computer`
