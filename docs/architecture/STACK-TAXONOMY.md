# Stack taxonomy — the Dirgha stack in one page

<!-- evidence: desktop/src/rpc/contract-inventory.test.ts -->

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
| Job / Order | `src/jobs/` (`schema.ts` `dirgha.job.v1`, `adapters/gpu.ts`, `projections.ts`, `evidence.ts`, `service.ts`, `client.ts`), CLI `dirgha jobs\|wallet\|market\|receipts`, doc `docs/jobs-protocol.md`; taxonomy roles in `docs/MODULES.md` § Job and marketplace routes |

Wire contract: WebSocket/stdio subprotocol `dirgha.rpc` (legacy `deepcode.rpc`), version `1.0`
(`desktop/src/rpc/browserRuntime.ts`, `desktop/src-tauri/src/sidecar.rs` `PROTOCOL_VERSION`,
`src/cli/subcommands/desktop.ts`). **128 methods** and **25 notifications** are declared in
`protocol/app-server.schema.json`; generated types are byte-checked (`npm run protocol:check`).

**Jobs and marketplace (Phase 0–1, 26 Dec 2026).** The `jobs` module adds the
canonical `dirgha.job.v1` work protocol under `src/jobs/` without a new peer
registry: Jobs/Orders map to `workflow`, the worker marketplace to `control`
(canonical `compute` provider registration stays with the GPU provider
registry), wallet and mandates to `economics`, receipts to `evidence`,
disputes to `workflow` + `economics`, and reputation to `discovery`. Routes and
CLI commands are recorded in [`docs/MODULES.md`](../MODULES.md) § Job and
marketplace routes; the schema, projections, receipt kinds and exit codes are
in [`docs/jobs-protocol.md`](../jobs-protocol.md).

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
- Ratios measured outside this worktree are not quoted here: only numbers that can be
  re-derived from committed files belong in this matrix, and the 87/128 figure above is the
  reproducible in-repo number.

| Capability | Desktop | CLI | TUI | Web/CP | Mobile | MCP | State |
|---|---|---|---|---|---|---|---|
| Threads/turns via one RPC | Verified (`desktop/src/rpc/`) | Verified (`src/cli/`) | Verified (`src/tui/`) | Verified (`packages/control-plane/src/chat/`) | Gap (outbox/queue only, `mobile/src/outbox/`) | Partial (`src/mcp/server.ts`) | one contract, uneven coverage |
| Approval center model | Verified (governance + presets) | Verified (`src/approvals/`) | Verified (`src/tui/approval.ts`) | Verified | Verified (`mobile/src/approvals/`) | Gap | desktop parity deepest |
| Receipt viewer / verify | Verified (evidence page, `desktop/src/features/evidence/EvidencePage.tsx`) | Verified (`receipts` subcommand + vectors) | Gap | Verified (`packages/control-plane/src/evidence/`) | Partial (evidence read, `mobile/evidence/`) | Gap | one chain, few viewers |
| Settings model | Verified (`settings/read·update`) | Verified | Partial | Verified | Partial | Gap | subsets only |
| Automations / runners / avatars | Verified (`features/automations/`, `features/agents/`) | Partial (goal CLI, no avatar RPC in desktop-uncalled list) | Gap | Verified (control-plane modules) | Gap | Gap | control-plane-first; desktop 41 methods uncalled |
| Signers/SBOM in release | Verified (`desktop/release-manifest.json`, SBOM in release assets) | Verified (npm provenance) | n/a | Partial | Gap | n/a | unsigned desktop installers remain a gap |

Honest gaps, 21 Dec 2026: the canonical cross-surface status ledger is maintained outside
this repository, so no status file ships here; native mobile has no live RPC; MCP surface
exposes a tool bridge, not the full 128-method contract; surface-wide parity ratios are
re-derived from committed artifacts only (see
[`../validation/desktop-gap-matrix.json`](../validation/desktop-gap-matrix.json)).

## 6. Security plane

One plane, modules as adapters: Dirgha aims at one policy decision model, one approval
model, one evidence/receipt format, one sandbox capability contract and one verification
path; Guard (Lokahi), Scan (Arniko), Witness (Hetu), TwinSight, Receipts, Approvals,
Sandbox/exec, Pay (Abundance), Mail (Machine Mail), Health (Sancho) and the remaining
primitives plug into it instead of running separate security products with separate rules
or ledgers ([`SECURITY-ARCHITECTURE.md`](SECURITY-ARCHITECTURE.md)).

Where the plane's parts run, relative to §1:

| Part | Location today | State |
|---|---|---|
| TS kernel | `src/safety/guard/` (Guard engine, decision log), `src/approvals/`, `src/receipts/`, `src/safety/sandbox/` | Canonical TS path; Guard decisions can embed canonical `guard.decision` receipts and signed head pins, and default product entry points construct the log through `createDefaultGuardDecisionLog` (signed when a local Dirgha ID key exists, unsigned otherwise); a canonical receipt from every gate decision is planned |
| WASM gate | `extensions/firefox-mv3/lokahi_gate.wasm` loaded by `src/safety/policy.ts` | Pinned gate; fails closed as `lokahi_gate_unavailable`; the TS `check --wasm-gate` path receipts the bundled verdict through the Guard decision log; the native Rust gate does not emit canonical receipts |
| Rust crates | `crates/lokahi-gate/` (gate, host policy/grant store), `crates/dirgha-core/` (host receipt chain, segment anchors, RFC 8785 JCS, canonical `dirgha.receipt/v1` verification, trust store, chain/Merkle checkpoints, legacy dialects, pure S2 ticket verifiers), `crates/dirgha-hostd/` (host ledger, `CONTAINMENT_NONE`), `crates/arniko-audit/` (scanner normalizer) | Parallel implementations; canonical receipt verification and the two pure S2 ticket verifiers have Rust parity against shared TS vectors; Rust host receipts remain a separate `dirgha.host.receipt/v1` schema with no unified schema yet; approval store/state machines remain TS/Python |
| Python sidecar | `app_server/_upstream/core/application/execution_security_policy.py`, `app_server/_upstream/core/harness/policy.py`, `app_server/_upstream/core/harness/sandbox.py`, `app_server/_upstream/core/application/approval_service.py` | Second policy/approval implementation; unification is planned |
| External module repos | Hetu, Arniko, TwinSight, Abundance, Machine Mail, Sancho (see [`../MODULES.md`](../MODULES.md)) | Separate repositories/processes, installed independently; adapter contracts only |

Enforcement (gate, approval check, sandbox) runs in the action path and fails closed;
evidence (receipts, ledgers, checkpoints, witness anchors) is produced alongside and is
verified offline by a third party. A module's result is evidence until a policy rule
consumes it, and adding a module grants no new authority. Today the primitives are still
separate across TS, Python and Rust; §8 of the security document and
[`RUST-CONVERSION.md`](RUST-CONVERSION.md) §1 record the gaps.
