# Stack taxonomy — the Dirgha stack in one page

**Wave S1, 21 Dec 2026.** Grounded in this repo at `7f7f975c`. Every path below was verified to
exist in this worktree; numbers carry the command behind them (§5). Nothing here is marketing copy.

## 1. Planes

| # | Plane | What it is | Where it lives |
|---|---|---|---|
| P1 | **Kernel** | Fast, local, always-on execution. Rust crates and the TS agent kernel; the Tauri shell boots the Python runtime as a sidecar | `crates/` (`native-host` = stdio JSON-RPC 2.0 MCP daemon, `dirgha-core`, `llm-router`, `dirgha-relay`, `memory-mgp`, `dirgha-channel`, `dirgha-cluster`, `dirgha-hostd`, `lokahi-gate`), `src/kernel/` (`agent-loop.ts`, `goal-loop.ts`), `desktop/src-tauri/src/sidecar.rs` |
| P2 | **Runtime** | The product brain: sessions, turns, providers, artifacts, automations, runners, skills, plugins, memory | `app_server/` (`kernel.py`, `server.py`, `store.py`, `checkpoints.py`, `workflow.py`), contract `protocol/app-server.schema.json`, `src/providers/`, `src/skills/`, `src/tools/`, `src/subagents/`, `packages/control-plane/src/runner/`, `packages/control-plane/src/automations/`, `packages/control-plane/src/avatars/` |
| P3 | **Governance** | Deterministic policy and proof. Access presets, approvals, receipts, evidence, SBOM hooks | `src/security/`, `crates/lokahi-gate/`, `src/approvals/` + `docs/APPROVALS.md`, `src/receipts/` (`chain.ts`, `merkle.ts`, `trust-store.ts`) + `docs/receipts.md`, `src/evidence/` + `docs/EVIDENCE-INDEX.md`, profiles in `docs/ENTERPRISE_STACK.md` |
| P4 | **Value modules** | Opt-in packages on top of P1–P3, present in this repo | Savvy: `src/savvy/`, `app_server/savvy.py` (standalone PyPI `dirgha-savvy` is a separate repo). Science/lab: `packages/science-kit/`, `packages/lab-*` (22 packages), `desktop/src/features/science/`, `desktop/src-tauri/src/science_runs.rs`. Payments: `packages/control-plane/src/billing/` (Razorpay-hosted subscriptions) |
| P5 | **Distribution** | How the stack reaches users | npm `@dirgha/code` (root `package.json`, bins `dirgha`, `dirgha-code`, `dirgha-native-host`), desktop installers (`desktop/release-manifest.json`, `docs/RELEASES.md`), deploy charts (`deploy/`, Helm path per `docs/ENTERPRISE_STACK.md`), docs/status (`docs/`, `llms.txt`), extensions (`extensions/firefox-mv3/`) |

## 2. Surfaces

| Surface | Implementation path in this repo |
|---|---|
| CLI | `src/cli/` (+ `src/cli/subcommands/`), launched by `bin/dirgha.mjs` |
| TUI | `src/tui/` (`renderer.ts`, themes `mono-theme.generated.ts`, `plain.ts`, approval flow `approval.ts`) |
| Desktop | `desktop/` React UI + `desktop/src-tauri/src/` Tauri shell; `sidecar.rs` speaks `dirgha.rpc` v1.0 over stdio |
| Web console | `packages/control-plane/` (Node HTTP service: threads, approvals, avatars, automations, billing, evidence); read-only loopback audit dashboard in `src/web/server.ts`. The public site is a separate repo, not here |
| Mobile | `mobile/` (Capacitor shell, `mobile/capacitor.config.json`; approvals/pairing in `mobile/src/approvals/`, `mobile/src/pairing/`) |
| MCP / IDE / extensions | `src/mcp/` (`server.ts`, `client.ts`, `tool-bridge.ts`), `crates/native-host/` (stdio JSON-RPC 2.0 daemon; Firefox native messaging not shipped), `extensions/firefox-mv3/`, LSP in `desktop/src-tauri/src/lsp.rs` |

## 3. Canonical objects

One lifecycle: Project → Session/Thread → Turn → Tool call → Approval → Artifact → Receipt.

| Object | RPC methods / definition site |
|---|---|
| Project | `project/list·add·read·update·remove` — `protocol/app-server.schema.json`, `app_server/store.py` |
| Session / Thread | `thread/start·list·read·rename·archive·delete·fork·resume`, execution + permission overrides `thread/execution/*`, `thread/permission/update` — domain model `app_server/_upstream/core/domain/thread.py` |
| Turn | `turn/start·enqueue·steer·read·list·interrupt·retry·input/read` |
| Tool call | streamed as notifications (25 defined) — `protocol/app-server.schema.json` (`Notifications`), bridge `src/mcp/tool-bridge.ts` |
| Approval | `approval/respond`, `hooks/approve` — `src/approvals/`, `docs/APPROVALS.md`, desktop governance verdicts `desktop/src/features/governance/` |
| Artifact | `artifact/list·read`, checkpoints `checkpoint/list·read·restore·delete` — `app_server/checkpoints.py` |
| Receipt | hash-chained `src/receipts/` (`receipt.ts`, `chain.ts`, `merkle.ts`, `trust-store.ts`), verify vectors `src/receipts/vectors/`, doc `docs/receipts.md`; browser proofs `browser/proof/list·read` |
| Provider connection | `provider/list·upsert·remove·test·discover`, OAuth `provider/login/start·poll·cancel`, `provider/logout` — `src/providers/` |
| Preset | `preset/list·current·select`; access preset inside settings: `SettingsSnapshot.security` (`desktop/src/generated/app-server.ts`), enforcement `app_server/_upstream/core/domain/execution_security.py` (`accessPreset` on `thread/permission/update`) |
| Goal | `thread/goal/get·set·pause·resume·continue·clear·checks/confirm·checks/dismiss` — `src/kernel/goal-loop.ts`, `docs/architecture/GOAL-LOOPS.md` |
| Automation | `automation/list·create·update·remove·run·runs` — `packages/control-plane/src/automations/`, desktop `desktop/src/features/automations/` |
| Runner | control plane `packages/control-plane/src/runner/`, sandbox + durability contracts `docs/architecture/RUNNER-SANDBOX.md`, `docs/architecture/DURABLE-RUNS.md` |
| Avatar | `packages/control-plane/src/avatars/`, desktop `desktop/src/features/agents/AvatarsPage.tsx`, relay pairing `docs/architecture/AVATARS.md` + `AVATARS-RELAYS.md` |

Wire contract: WebSocket/stdio subprotocol `dirgha.rpc` (legacy `deepcode.rpc`), version `1.0`
(`desktop/src/rpc/browserRuntime.ts`, `desktop/src-tauri/src/sidecar.rs` `PROTOCOL_VERSION`,
`src/cli/subcommands/desktop.ts`). **128 methods** and **25 notifications** are declared in
`protocol/app-server.schema.json`; generated types are byte-checked (`npm run protocol:check`).

## 4. Unified-experience rules

1. **One RPC contract.** Every surface consumes `protocol/app-server.schema.json`; no surface
   defines its own method set. Generated types are committed and byte-checked; the desktop's
   method coverage is guarded by a test (`desktop/src/rpc/contract-inventory.test.ts`).
2. **One approval model.** Same `accessPreset`/`approval/respond` semantics from CLI, TUI,
   Desktop and Mobile; presets come from `settings/read·update` (`security` object), per-session
   override via `thread/permission/update` with `riskAcknowledged` for `full_access`.
3. **One receipt chain.** All surfaces verify the same `src/receipts/` chain; desktop Verify
   pane and CLI `receipts verify` read the same trust store (`src/receipts/trust-store.ts`).
4. **Shared design tokens.** Generated theme sources (`src/tui/mono-theme.generated.ts`,
   `desktop` token set) replace hand-tuned palette drift.
5. **Same settings model.** `settings/read·update` is the single settings surface; surfaces
   render subsets, never private stores.
6. **Honest degradation.** A surface that cannot reach the runtime shows the degradation
   (e.g. approval-required fallback when the sandbox probe fails, `app_server/env_scrub.py` /
   sandbox probe per S0 fixes), not a silent success.

## 5. Surface parity matrix — verified vs gap

Counts below derived in this worktree at `7f7f975c`, 21 Dec 2026:

- **RPC contract:** 128 methods declared, 25 notifications (`protocol/app-server.schema.json`,
  counted from `MethodParams.properties` / `required`).
- **Desktop calls 87 of 128** per the coverage guard `desktop/src/rpc/contract-inventory.test.ts`
  (`EXPECTED_UNCALLED` = 41, including all 8 `thread/goal/*`, `workflow/list·read`, OAuth and
  `git/branch|pull-request|worktree` methods).
- The wave brief's figures "Desktop 16/34 verified, program 124/229 per STACK-STATUS" are
  **brief-provided, not re-derived here** — those ratios do not appear in this worktree; the
  87/128 figure above is the reproducible in-repo number.

| Capability | Desktop | CLI | TUI | Web/CP | Mobile | MCP | State |
|---|---|---|---|---|---|---|---|
| Threads/turns via one RPC | Verified (`desktop/src/rpc/`) | Verified (`src/cli/`) | Verified (`src/tui/`) | Verified (`packages/control-plane/src/chat/`) | Gap (outbox/queue only, `mobile/src/outbox/`) | Partial (`src/mcp/server.ts`) | one contract, uneven coverage |
| Approval center model | Verified (governance + presets) | Verified (`src/approvals/`) | Verified (`src/tui/approval.ts`) | Verified | Verified (`mobile/src/approvals/`) | Gap | desktop parity deepest |
| Receipt viewer / verify | Verified (evidence page, `desktop/src/features/evidence/EvidencePage.tsx`) | Verified (`receipts` subcommand + vectors) | Gap | Verified (`packages/control-plane/src/evidence/`) | Partial (evidence read, `mobile/evidence/`) | Gap | one chain, few viewers |
| Settings model | Verified (`settings/read·update`) | Verified | Partial | Verified | Partial | Gap | subsets only |
| Automations / runners / avatars | Verified (`features/automations/`, `features/agents/`) | Partial (goal CLI, no avatar RPC in desktop-uncalled list) | Gap | Verified (control-plane modules) | Gap | Gap | control-plane-first; desktop 41 methods uncalled |
| Signers/SBOM in release | Verified (`desktop/release-manifest.json`, SBOM in release assets per `mission-control/STACK-STATUS.md`) | Verified (npm provenance) | n/a | Partial | Gap | n/a | unsigned desktop installers remain a gap |

Honest gaps, 21 Dec 2026: no `STACK-STATUS.md` inside this repo (canonical copy lives in
`mission-control/` outside the worktree); native mobile has no live RPC; MCP surface exposes a
tool bridge, not the full 128-method contract; the 16/34 and 124/229 ratios cited in the wave
brief need a re-derivation pass before they can be quoted anywhere public.
