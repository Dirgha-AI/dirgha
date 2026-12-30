# Security architecture — one Dirgha security plane, modules as adapters

<!-- evidence: src/receipts/__tests__/vectors.test.ts -->

**Status:** architecture (public-safe) · **Date:** 22 December 2026
**Scope:** as-built design grounded in this repository. Every existing path cited below was
checked in this worktree; proposed interfaces and planned work are marked **proposed** or
**planned** and are not shipped behaviour. This document is not a certification, audit
opinion or compliance claim.

Related documents: [`STACK-TAXONOMY.md`](STACK-TAXONOMY.md),
[`RUST-CONVERSION.md`](RUST-CONVERSION.md),
[`002-mesh-security.md`](002-mesh-security.md),
[`004-trust-levels.md`](004-trust-levels.md),
[`../security/OVERVIEW.md`](../security/OVERVIEW.md),
[`../security/SECURITY-QUESTIONNAIRE.md`](../security/SECURITY-QUESTIONNAIRE.md),
[`../security/BENCHMARK-EVALUATION-PLAN.md`](../security/BENCHMARK-EVALUATION-PLAN.md),
[`../GUARD.md`](../GUARD.md), [`../receipts.md`](../receipts.md),
[`../APPROVALS.md`](../APPROVALS.md), [`../safety.md`](../safety.md),
[`../MODULES.md`](../MODULES.md), [`../KNOWN-LIMITS.md`](../KNOWN-LIMITS.md).

## 1. Design goal and principles

**Design goal.** Dirgha has **one security plane**: one policy decision model, one approval
model, one evidence/receipt format, one sandbox capability contract, and one verification
path. Guard (Lokahi), Scan (Arniko), Witness (Hetu), TwinSight, Receipts, Approvals,
Sandbox/exec, Pay (Abundance), Mail (Machine Mail), Health (Sancho) and the remaining
primitives are **modules that plug into that plane as adapters**, not separate security
products with separate rules or ledgers.

The principles below are the contract the architecture aims at; §8 states which parts are
implemented today and which are design.

1. **Default deny.** A rule engine that finds no matching allow refuses; the Guard rule
   model is deny-wins (any deny beats ask, ask beats allow, no match denies) in
   `src/safety/guard/engine.ts` and `docs/GUARD.md`. The WASM gate fails closed with
   `lokahi_gate_unavailable` when missing, unloadable or invalid (`src/safety/policy.ts`).
2. **Deterministic decisions.** Policy evaluation is pure and reproducible: no timestamps or
   random ids enter the explain trace, which is hashed with RFC 8785 canonical JSON
   (`src/safety/guard/explain.ts`, `src/safety/guard/types.ts`,
   `src/safety/lokahi-crypto.ts`). The Rust gate has its own deterministic rule ids and
   canonical action digest (`crates/lokahi-gate/src/lib.rs`).
3. **Verifiable evidence.** Every decision and action should produce a receipt or ledger
   entry that can be checked offline without trusting the running service: canonical
   `dirgha.receipt/v1` (`src/receipts/receipt.ts`), hash-chained ledgers and RFC 6962 Merkle
   checkpoints (`src/receipts/chain.ts`, `src/receipts/merkle.ts`), and a trust store keyed by
   `key_id` (`src/receipts/trust-store.ts`). The Rust host has a parallel
   `dirgha.host.receipt/v1` chain (`crates/dirgha-core/src/host.rs`) and also verifies
   canonical `dirgha.receipt/v1` receipts offline (`crates/dirgha-core/src/receipt.rs`);
   the two schemas still have no single unified format, and unifying them is planned,
   not done.
4. **Local-first, no telemetry by default.** CLI/TUI and desktop need no account or server;
   state stays under `~/.dirgha` and the workspace. Telemetry is off unless opted in, with
   `DIRGHA_TELEMETRY=0` as a hard kill switch (`docs/privacy/CLI-TELEMETRY.md`,
   `docs/security/OVERVIEW.md` §2).
5. **Fail closed.** Missing gate, malformed rule file, invalid call, evaluation error, or a
   failed audit/decision-log write downgrades allow/ask to deny (`guard.audit_unavailable`,
   `guard.evaluation_error`, `guard.invalid_call`, `invalid_permission_rule` in
   `src/safety/guard/types.ts`). Unknown approval states render no action
   ([ADR-0002](../adr/0002-approval-state-machines.md)). In `auto`/`strict` sandbox mode a
   missing adapter refuses rather than running uncontained (`docs/safety.md`).
6. **Least privilege.** Modules receive the minimum capability needed; built-in denies cannot
   be weakened by user, project or module rules (`docs/GUARD.md` §4). The sandbox starts
   from an empty root, binds only declared paths and drops capabilities
   (`src/safety/sandbox/bwrap.ts`). Control-plane roles are ordered `owner` > `admin` >
   `approver` > `viewer` (`packages/control-plane/src/auth/routes.ts`).
7. **Separation of enforcement from evidence.** Enforcement (gate, approval check, sandbox)
   runs in the action path and fails closed. Evidence (receipts, ledgers, checkpoints,
   witness anchors) is produced alongside and verified independently — offline by a third
   party. A valid signature proves integrity and authorship, not that a decision was wise
   (`docs/receipts.md` "Limitations"). A module never gets to waive enforcement by writing
   a receipt.

## 2. Module map

Status key: **verified** = implemented path exists in this worktree; **external** = separate
repository/module per [`../MODULES.md`](../MODULES.md) or absent from this tree; **planned** =
design only. "Trust boundary" is where the module's code executes relative to the local user.

| Module | Role in the security plane | Where it runs | Trust boundary | Status |
|---|---|---|---|---|
| **Dirgha Guard (Lokahi)** | Canonical policy engine: deny-wins rule evaluation, deterministic explain trace, decision log; pre-execution WASM gate (shell, paths, secrets, network, robot kinematics, S2 check) | TS kernel `src/safety/guard/` (`createGuard`, `GuardAdapter`, `createGuardAdapter`); WASM `crates/lokahi-gate/src/lib.rs` → `extensions/firefox-mv3/lokahi_gate.wasm` loaded by `src/safety/policy.ts`; Rust kernel calls the gate directly; desktop Python policy engine remains separate (`app_server/_upstream/core/application/execution_security_policy.py`) | Local process + WASM sandbox; same OS user inside the boundary | **verified** in-repo (bundled module per `modules.manifest.json`; package-ahead-of-tag drift recorded in `docs/MODULES.md`) |
| **Dirgha Scan (Arniko)** | Scanner/SARIF/VEX: normalize scanner findings into SARIF v2.1.0, budget-bounded workspace scan, pre-commit and agent-output secret hooks, control-plane scan-evidence ingest | In-repo `crates/arniko-audit/src/lib.rs`, `src/security/builtin-secret-scanner.ts`, `src/security/arniko-hooks.ts`, `packages/control-plane/src/scans/ingest.ts`; external repo `github.com/Dirgha-AI/arniko` (separate module) | Scans untrusted repository content offline; SARIF/VEX ingest crosses the control-plane HTTP boundary | **verified** in-repo adapters; external module **external** (separate, version drift recorded in `docs/MODULES.md`) |
| **Dirgha Witness (Hetu)** | Checkpoints, witness quorum, deterministic adjudication, settlement anchors | External repo `github.com/Dirgha-AI/Hetu` (separate, version unknown); in-repo hook points: `AnchorHook` / `publishCheckpointAnchor` in `src/receipts/chain.ts`, `Anchor` / `verify_anchored_run` in `crates/dirgha-core/src/segment.rs` | External trust domain; anchor verification is a callback at the receipt boundary | Hook **verified** in-repo; external module **external**; concrete witness wiring **planned** |
| **TwinSight** | Visual-state honesty verification for computer-use: counterfactual UI pairs and dual-oracle checks that test whether an agent reads interface state rather than guessing | Not present in this repository; an external workspace/repository holds the benchmark and CI gate. No in-repo path or public URL is recorded here | External evaluation harness; its results are untrusted input until verified and receipted | **external**; policy/verification module integration **planned** |
| **Receipts** | Canonical `dirgha.receipt/v1` envelope, Ed25519 signature, hash-chained ledger entries, RFC 6962 Merkle inclusion/consistency proofs, signed epoch checkpoints, trust store, frozen conformance vectors | TS kernel `src/receipts/` (`receipt.ts`, `chain.ts`, `merkle.ts`, `trust-store.ts`, `adapters.ts`, `schema/`, `vectors/`); Rust canonical verification parity `crates/dirgha-core/src/receipt.rs` (plus `jcs.rs`, `receipt_kind.rs`, `trust_store.rs`, `chain.rs`, `merkle.rs`, `receipt_legacy.rs`, `approval.rs`; tests in `crates/dirgha-core/tests/`); Rust host chain `crates/dirgha-core/src/host.rs`; host ledger `crates/dirgha-hostd/src/lib.rs` | Local process; offline verification needs only the trust store and public key | **verified** TS canonical path and Rust canonical verification parity against shared vectors; Rust host path is a separate schema, schema unification **planned** |
| **Approvals** | Canonical `dirgha.approval/v1` record model, digest-bound decisions, expiry, idempotent double-decide, persisted local step-up grants for high-risk kinds, m-of-n quorum verification, S2 ticket path, local JSONL queue and control-plane SQLite queue | TS `src/approvals/` (`model.ts`, `store.ts`, `quorum.ts`, `adapters.ts`, `wait.ts`); quorum/ticket contract `src/safety/approval-contract.ts`; TUI prompt `src/tui/approval-quorum.ts` + `src/tui/ink/ink-approval-bus.ts`; control plane `packages/control-plane/src/approvals/`; desktop Python `app_server/_upstream/core/application/approval_service.py` | Local store on disk; control-plane queue behind authenticated HTTP; Python upstream queue separate | **verified** canonical model + quorum verifier; quorum votes enforced by the local approval store and the durable `ApprovalWaiter`; interactive TUI prompt is quorum-backed when configured (record-bound, keypress denies only, votes re-verified) and otherwise keeps the single-approver 45 s keypress path; local step-up grants **verified** (kind policy, digest binding, TTL, restart); control-plane step-up **verified**, m-of-n quorum counted from persisted votes **verified**, and S2 ticket verification for quorum votes **verified when an approver ring is configured** (without a ring votes are server-signed only) |
| **Sandbox / exec** | OS process confinement for shell/git tools and the durable runner, with honest per-tier capability reporting | TS `src/safety/sandbox/` (`bwrap.ts`, `seatbelt.ts`, `windows.ts`, `landlock.ts`, `noop.ts`, `capabilities.ts`, `iface.ts`); Python sidecar `app_server/_upstream/core/harness/sandbox.py` + `windows_sandbox.py`; control-plane runner `packages/control-plane/src/runner/sandbox.ts`; Rust hostd `crates/dirgha-hostd/src/lib.rs` (`CONTAINMENT_NONE`) | OS process boundary sharing the host kernel; same-user boundary not crossed | **verified** Linux bwrap tier with red-team report `docs/security/sandbox-redteam-report.json`; seatbelt partial; Windows Job Object lifetime-only; egress allowlist policy/reporting layer implemented (`egress.ts`, default-deny, honest `not-enforced`); per-session secret broker implemented in-process (`secrets.ts`: session-scoped registration, per-invocation grants with TTL, fail-closed resolution, no disk/vault/keyring), wired into the shell sandbox and durable-runner env (`RunnerSubmitRequest.secretEnvKeys`; journal stores names with `[redacted]` values, resume fails closed without a resolver); no microVM tier |
| **Pay (Abundance)** | Spend authority: budgeted wallets, caps, dual-signature escrow, payment rails | External repo `github.com/Dirgha-AI/abundance` (separate, 0.1.1). In-repo touch points: Guard action `spend` in `src/safety/guard/types.ts`, approval kind `spend` in `src/approvals/model.ts`, billing routes `packages/control-plane/src/billing/routes.ts` (mock rail is server configuration only, [ADR-0003](../adr/0003-billing-mock-isolation.md)) | External module; any payment action should enter through the same gate/approval boundary | **external** module; in-repo spend adapter wired in `src/pay` (`createSpendAdapter`, injected `PayRailClient`, fake for tests) and approval request creation wired in-repo (`requestPayApproval` in `src/pay/approval-request.ts` builds the exact `spend` record the adapter verifies); live settlement and keys stay external |
| **Mail (Machine Mail / MIMP)** | Sovereign mail for agents, robots, phones and machines | External repo `github.com/Dirgha-AI/machine-mail` (separate). In-repo: `src/mail` send boundary (`createMailAdapter`: Guard `network` action under `tool: "mail_send"`, `mail_send` approval kind, deterministic `mail.send.*` receipts, injected `MailClient`); `requestMailApproval` in `src/mail/approval-request.ts`; `mailSendApprovalInput` in `src/approvals/adapters.ts`; Guard adapter contract documented in `docs/GUARD.md` §4 (`module: "machine-mail"`) | External module; mail send/read/delete intents cross into Dirgha via adapter | **external** module; in-repo send adapter wired in `src/mail` (`MailClient` injected, fake for offline tests) and approval request creation wired in-repo (`requestMailApproval` binds the exact recipient and message digest); live delivery and credentials stay external |
| **Health (Sancho)** | Offline-first clinical platform: intake, safety screen, signed records, FHIR export | External repo `github.com/Dirgha-AI/sancho` (separate). In-repo: `sanchoTwoStepApprovalInput` in `src/approvals/adapters.ts`; Guard adapter contract documented in `docs/GUARD.md` §4 (`module: "sancho"`) | External module; patient-data safety intents must be masked before entering traces | **external**; adapter contract documented, wiring lives in the Sancho module |

Adjacent in-repo primitives that are not separate modules: `src/safety/sandbox/` (above),
`src/identity/` (key lifecycle and trust-store adapters per `docs/identity.md`),
`src/evidence/` (decision receipts, bundles, DSSE slice; `src/evidence/SURFACES.md` records
that gateway, Rust host and policy-trace surfaces are separate today), and the desktop Tauri
host (`desktop/src-tauri/src/sidecar.rs` env scrub).

## 3. The plug-in contract

A module plugs into the security plane by implementing adapters for the interfaces below.
Where a concrete interface exists in code it is named; where only the shape is agreed it is
marked **proposed**.

### 3.1 Decision gate interface — proposal → allow / ask / deny (+ receipt)

**Implemented (TS).** `GuardCall` (`{ tool, action, target, inputs?, actor?, metadata? }`)
and `GuardDecision` (`schemaVersion: "dirgha.guard.decision.v1"`, `effect: "allow" | "ask" |
"deny"`, `allowed`, `requiresApproval`, `ruleIds`, `reason`, `policyVersion`, `trace`) in
`src/safety/guard/types.ts`. `GuardAdapter<TCall>` with `module`, `toGuardCall`, `check`,
`enforce` is exported from `src/safety/guard/adapters.ts`; `createGuardAdapter`,
`createToolCallGuardAdapter`, `createMcpGuardAdapter` and `createSavvyGuardAdapter` are the
concrete adapters. `createGuard` (`src/safety/guard/engine.ts`) evaluates the rule set;
`createGuardDecisionLog` (`src/safety/guard/decision-log.ts`) appends
`dirgha.guard.decision-log.v1` records (optionally embedding a canonical `guard.decision`
receipt from `src/safety/guard/decision-receipt.ts`) and writes a `permission_decision`
audit entry via `src/safety/decision-audit.ts`; `createGuardDecisionLogHead` signs the
record count + chain head. Module-specific rules are ordinary canonical rules passed to
`createGuard({ rules })` and merge under deny-wins; built-in denies cannot be weakened.

**Implemented (WASM / Rust).** `evaluateLokahiGateSync` in `src/safety/policy.ts` loads
`extensions/firefox-mv3/lokahi_gate.wasm` and returns `{ allowed, reason }` or
`lokahi_gate_unavailable`. The Rust crate exposes `ActionProposal` (tool, payload, safety
class, approval fields, joint-velocity fields), `GateVerdict` (`Allow`, `Deny`, `DenyTimeout`,
`DissentFreeze`), `GateContext`, `canonical_action_digest` (BLAKE3 over canonical action
material), `evaluate_proposal`, `evaluate_proposal_with_context` and
`authorize_host_action` in `crates/lokahi-gate/src/lib.rs`. The C-ABI entry point is
`lokahi_c_abi_evaluate_utf8`; `crates/lokahi-gate/tests/parity_vectors.rs` pins native and
C-ABI outcomes against `crates/lokahi-gate/tests/fixtures/parity-vectors.json`.

**Proposed.** One cross-module gate port — `evaluate(proposal)` returning
`{ effect, reason, ruleIds, policyVersion, trace, receiptRef }` — that wraps the Guard engine
and the WASM gate and emits a receipt for every allow/ask/deny. A single proposal schema
(`dirgha.security.proposal/v1`, **proposed**) shared by TS, Python and Rust, with `ask`
mapped to the approval contract in §3.3 and `deny` mapped to a receipt with no side effect.
The TS Guard decision log is still separate from the receipt chain, but it can now embed a
canonical `guard.decision` receipt per record when a signer is configured and be pinned by
a signed Ed25519 head (`count` + `head`), so prefix truncation is detectable. Default
product entry points construct that log through `createDefaultGuardDecisionLog`
(`src/safety/guard/default-log.ts`), signing every record when a local Dirgha ID key exists
and writing unsigned hash-chained records when none exists; malformed identity state or an
invalid existing log fails closed. The bundled WASM verdict is wrapped into the same
canonical Guard decision by `enforceWasmGate` (`src/safety/guard/wasm-gate.ts`) when it is
given a log, while the native Rust gate still does not emit canonical receipts and one
cross-module gate port remains **planned** (§7 phase 1).

### 3.2 Evidence / receipt interface — `dirgha.receipt/v1`

**Implemented (TS).** Exact envelope fields `schema`, `kind`, `key_id`, `algorithm`,
`payload`, `payload_sha256`, `issued_at`, `nonce`, `signature` in
`src/receipts/schema/dirgha.receipt.v1.schema.json`; `signReceipt`, `verifyReceipt`,
`verifyForIngest`, `ReplayGuard` in `src/receipts/receipt.ts`; canonicalization and SHA-256
helpers in `src/receipts/canonical.ts`; ledger entries `dirgha.receipt-chain-entry/v1`,
signed checkpoints `dirgha.receipt-checkpoint/v1`, `createReceiptChain`, `verifyChain`,
`createSignedCheckpoint`, `verifyLedger` in `src/receipts/chain.ts`; RFC 6962 Merkle
primitives in `src/receipts/merkle.ts`; `TrustStore`, `keyResolverFromLookup` in
`src/receipts/trust-store.ts`; adapters for legacy decision receipts, audit entries and
evidence bundles in `src/receipts/adapters.ts`; frozen cross-format vectors in
`src/receipts/vectors/receipts-v1.json` (tested by `src/receipts/__tests__/vectors.test.ts`).
`verifyReceipt` never throws on malformed input and returns named failure reasons
(`malformed_receipt`, `signature_invalid`, `unknown_key_id`, `key_revoked`,
`replay_detected`, etc.); unsigned or keyless legacy records report `legacy-unchecked` with
`ok: false`.

**Implemented (Rust, separate schema).** `crates/dirgha-core/src/host.rs` defines
`Receipt`, `ReceiptBody`, `HostManifest`, `verify_receipt_chain` for
`dirgha.host.receipt/v1`; `crates/dirgha-hostd/src/lib.rs` appends fsynced receipts and
exposes `verify_ledger_file`; `crates/dirgha-core/src/segment.rs` defines `SegmentHead` and
`Anchor` (`dirgha.host.segment-head/v1`, `dirgha.host.anchor/v1`). These are not the same
wire format as `dirgha.receipt/v1`.

**Implemented (Rust canonical verification parity).** `crates/dirgha-core/src/jcs.rs`
mirrors RFC 8785 canonicalization, and `crates/dirgha-core/src/receipt.rs` verifies the
canonical `dirgha.receipt/v1` envelope (exact field set, payload digest, Ed25519 signature,
kind/payload binding, trust-store and key clock policy, opt-in `issued_at` freshness, replay
guard and `expected` binding). `crates/dirgha-core/src/chain.rs` and
`crates/dirgha-core/src/merkle.rs` cover the canonical chain, Merkle checkpoints and
inclusion/consistency proofs; `crates/dirgha-core/src/receipt_legacy.rs` covers the `labs`,
`contextdesk` and `core` dialects; `crates/dirgha-core/src/approval.rs` covers the two pure
`lokahi.s2.v1` ticket verifiers. Both languages consume the same frozen corpora
(`src/receipts/vectors/` and `fixtures/receipts/jcs-parity-v1.json`); the Rust parity
suites live in `crates/dirgha-core/tests/`. This does not unify the two receipt schemas:
`dirgha.host.receipt/v1` remains a separate format; the async anchor-publishing hook,
legacy audit/decision chain adapters and legacy replay token shapes remain TS-only, and
rotation scheduling and revocation propagation remain out of scope.

**Proposed.** A module-facing evidence port: `emit(kind, payload, keyRef) → receipt` and
`verify(receipt, resolver) → result`, backed by `src/receipts/` as the single emitter. A
module never invents its own receipt schema; existing dialects are accepted only through
`src/receipts/adapters.ts`.

### 3.3 Approval quorum interface — m-of-n, expiry, step-up

**Implemented.** Canonical record `dirgha.approval/v1` in `src/approvals/model.ts`:
`ApprovalRecord` carries `action.inputDigest`, `riskLevel`, `stepUp`, `ttlSeconds`,
`expiresAt` (max 3600 s), `status`, `decision`, `auditRef`, `receiptRef`; `applyDecision`
implements expiry, deny-wins, idempotent double-decide and step-up via the
`StepUpVerifier` hook; `defaultStepUpVerifier` is a presence/shape check (listed method and
a proof string of at least 8 characters) used for non-TOTP methods, while the control
plane's `packages/control-plane/src/approvals/totp-stepup.ts` verifies a `totp` proof
against the decider's enrolled secret. No WebAuthn verifier ships in-tree; WebAuthn is
injected. Adapters:
`ApprovalQueueAdapter` with `list`, `get`, `request`, `decide`, `cancel`, `verify`;
`createLocalApprovalAdapter`, `createHttpApprovalAdapter`, `createSurfaceAdapters`
(`desktop`, `web`, `cli`, `mail`, `sancho`, `mobile`), `mailSendApprovalInput`,
`sanchoTwoStepApprovalInput` in `src/approvals/adapters.ts`. Local store
`LocalApprovalStore` (`src/approvals/store.ts`, hash-chained JSONL); waiter
`ApprovalWaiter` / `createPollingApprovalWaiter` (`src/approvals/wait.ts`); control-plane
queue in `packages/control-plane/src/approvals/service.ts` with signed decisions and an
append-only `approval_audit` table (`docs/APPROVALS.md`).

Quorum: `src/safety/approval-contract.ts` exports `UnifiedApprovalConfig` (`m`, `n`,
`ttlSeconds`), `APPROVAL_CONFIG_SINGLE_45S` (`{1,1,45}`),
`APPROVAL_CONFIG_QUORUM_900S` (`{2,3,900}`), `validateApprovalConfig`,
`createUnifiedApprovalTicket` and `verifyUnifiedApproval`. Verification enforces exact
action-digest binding, distinct approver id and distinct Ed25519 key, requester/self
exclusion, expiry and optional window close (silence is refusal), replay nonces, and fails
closed with a named reason. The TypeScript ticket is `lokahi.s2.v1`
(`src/safety/lokahi-conformance.ts`); the native Rust approval uses a BLAKE3 action digest
and is a separate wire contract (`docs/safety.md` "S2 approvals"). Per-surface approval
state machines are fixed by [ADR-0002](../adr/0002-approval-state-machines.md).

**Local step-up enforcement.** `src/approvals/stepup.ts` requires a persisted
grant before approve for `spend`, `release`, `policy_override` and
`data_export`: an action-bound grant covers the approval id plus its action
digest, a session grant covers one operator for a 300s TTL, and grants live in
a signed append-only log next to the queue. A missing, expired, tampered or
wrong-operator/wrong-approval grant fails closed with `step_up_required`; deny
and non-high-risk kinds are unchanged. This is explicit local confirmation
bound to the local store and OS operator, not password or WebAuthn
authentication; the control-plane requires a recent session step-up for
high-risk approve decisions and accepts the account password or an enrolled
TOTP code as that step-up. Independently, an approval `{ method: "totp" }`
proof is verified in-tree: RFC 6238, 6 digits, 30 s, +/-1 step, the decider's
sealed secret, the shared per-user replay high-water mark, and only the
SHA-256 `proofDigest` persisted.

**Implemented (runtime quorum).** `LocalApprovalStore` (`src/approvals/store.ts`) accepts a
`quorumVerifier` and `applyDecision` (`src/approvals/model.ts`) collects signed votes for
records requested with `quorum: { m, n }`: deny-wins, one vote per approver, idempotent
replay, expiry and restart-safe replay from the JSONL log. `createS2QuorumVerifier`
(`src/approvals/quorum.ts`) bridges record + votes to `verifyUnifiedApproval`, binding
tickets to the record's stored `s2ActionHash` and using the record TTL as the approval
window. A counted vote persists the exact verified ticket in the hash-chained decision
event, so the log is also the durable S2 ticket-nonce ledger: before appending another
vote the store rebuilds the spent-nonce set (`src/approvals/nonce-ledger.ts`) and refuses
a ticket replayed on the same or another approval with `ticket_replayed`, across restarts
(the control plane gets the same guarantee from a unique index on
`approval_votes.ticket_nonce`). No secret key material is stored. The durable waiter
`createDurableApprovalWaiter` (`src/approvals/wait.ts`, CLI `dirgha approvals wait`)
re-reads persisted state, honours expiry, never treats a pending/partial quorum as
approved, re-verifies before reporting approval, and returns `unverified` on store errors
(ADR-0002). `docs/APPROVALS.md` documents the flow.

**Implemented.** The interactive TUI approval prompt can be quorum-backed
(`approvalQuorum` + `approvalApprovers`): it creates a canonical
digest-bound approval record, the local keypress can only deny, and the action
proceeds only after the persisted record is approved and its m-of-n votes are
re-verified by the prompt itself. **Proposed / gap.** The TUI still defaults to
the single-approver 45 s keypress prompt when no quorum is configured; a
WebAuthn verifier behind `StepUpVerifier` (TOTP is built in on the control
plane) and a cross-language approval adapter are **planned**.

### 3.4 Scanner interface — findings → SARIF/VEX → policy input

**Implemented.** `crates/arniko-audit/src/lib.rs` exports `RawScannerFinding`,
`NormalizedSarifFinding`, `FindingSeverity`, `normalize_and_deduplicate`,
`compute_finding_fingerprint`, `parse_gitleaks_json`, `parse_semgrep_json`,
`parse_trivy_json`, `scan_source_text`, `scan_directory_with_budget` (with `ScanBudget`),
`parse_cyclonedx_sbom`, `export_sarif_v2_1_json` and `synthesize_symbolic_patch`. The CLI
zero-dependency secret scanner is `scanTextForSecrets` / `scanDirectoryForSecrets` in
`src/security/builtin-secret-scanner.ts`; `checkArnikoToolGuard` in
`src/security/arniko-hooks.ts` blocks hardcoded secrets on agent output and scans before
commit/push in `team`/`enterprise` profiles (`docs/ENTERPRISE_STACK.md` §5). Control-plane
ingest `packages/control-plane/src/scans/ingest.ts` exports `ScanKind` (`arniko-json`,
`sarif`, `cyclonedx`, `openvex`, `csaf`), `detectScanKind`, `parseScanDocument` and maps
scanner findings into scan evidence (`POST /api/v1/scans/ingest`). A missing scanner binary
is reported missing, never clean.

**Proposed.** A scanner module port: `scan(target) → { findings, sarif, vex?, coverage }`
and a deterministic **policy-input mapping** `findings → obligations`. A first,
library-only slice of that mapping exists: `src/security/findings-to-rule.ts`
turns a normalized finding into a proposed Guard deny/ask rule with a stable id
and canonical digests, gated by a digest-bound approvals TTL and receipted
through the shared receipt path (`docs/GUARD.md` §7). It does not change Guard's
decision automatically. `dirgha scan` still does not invoke it automatically, but
`dirgha scan propose` explicitly maps findings to draft `deny`/`ask` rules without writing
a permissions file, and `dirgha scan apply` writes one rule only after an approval is
verified (`src/cli/subcommands/scan.ts`; `docs/GUARD.md` §7). Binding a finding fingerprint
into a runtime Guard decision remains **planned** (§7 phase 3).

### 3.5 Witness / anchor interface — checkpoint / Merkle

**Implemented.** `AnchorHook` and `publishCheckpointAnchor` in `src/receipts/chain.ts`;
a checkpoint's optional `anchor` field (`{ scheme, reference }`) is covered by the
checkpoint signature, `verifyLedger` accepts an optional `anchorVerifier`, and
`verifyCheckpointChain` checks signatures, digests, increasing epochs and non-shrinking tree
sizes. Merkle inclusion and consistency proofs are built and verified in
`src/receipts/merkle.ts` and `src/receipts/chain.ts`. Rust side: `Anchor` and
`verify_anchored_run` in `crates/dirgha-core/src/segment.rs`; the `dirgha-hostd` CLI
exposes `head` and `anchor` subcommands (`crates/dirgha-hostd/src/main.rs`). Anchoring in
`src/receipts/` is a hook and metadata field only: no network publishing is performed
(`docs/receipts.md` "Limitations").

**Proposed.** A witness module port: `anchor(checkpoint) → anchorRef` and
`verifyAnchor(checkpoint, anchorRef, trust) → result`, implemented by Dirgha Witness (Hetu)
or any independent witness. The Dirgha side keeps the `AnchorHook` callback as the only
coupling; the witness returns a verifiable reference that is bound into the signed
checkpoint. Concrete Hetu wiring is **planned** (§7 phase 3).

## 4. Request and data flow

The governed action path from an agent proposal to independently verifiable evidence:

```mermaid
flowchart TB
    A["Agent / module action proposal<br/>(tool, action, target, masked inputs)"] --> G["Dirgha Guard policy gate<br/>deny-wins rules + WASM gate"]
    G -->|deny / fail closed| R1["Receipt: DENY with rule ids<br/>(no side effect)"]
    G -->|ask| AP["Approval contract<br/>digest-bound, expiry, step-up, quorum"]
    AP -->|refused / expired / no quorum| R1
    AP -->|approved| S
    G -->|allow| S["Sandboxed execution<br/>bwrap / seatbelt / Job Object / off"]
    S --> EX["Tool / host effect<br/>(local tool, hostd loopback, module)"]
    EX --> R2["Receipt emission<br/>dirgha.receipt/v1"]
    R2 --> L["Ledger hash chain<br/>chain entry + Merkle checkpoint"]
    L --> V["Offline verification<br/>trust store + public key"]
    L --> W["Witness / anchor hook<br/>(checkpoint anchor reference)"]
    R1 --> R2
```

Step by step, with the code that owns each step today:

1. **Proposal.** A surface or module translates its native call into a normalized proposal:
   TS modules use `GuardAdapter.toGuardCall` → `GuardCall` (`src/safety/guard/adapters.ts`);
   the Rust/WASM path uses `ActionProposal` (`crates/lokahi-gate/src/lib.rs`); the desktop
   Python path uses its own permission engine (`app_server/_upstream/core/application/execution_security_policy.py`,
   `app_server/_upstream/core/harness/policy.py`). Inputs are masked before entering a trace
   or log (`src/safety/guard/masking.ts`).
2. **Policy gate.** `createGuard` evaluates deny-wins rules; `evaluateLokahiGateSync` runs
   the pinned WASM gate; either can refuse. Missing/invalid gate → `lokahi_gate_unavailable`
   (`src/safety/policy.ts`). Every executor permission decision appends a redacted
   `permission_decision` audit entry and fails closed if the audit write fails
   (`docs/safety.md`).
3. **Approval if required.** `effect: "ask"` or S2 (`S2HardwareOrCritical`) opens an
   approval through the approval bus (`src/safety/approval-bus.ts`) or the canonical queue
   (`src/approvals/`). The decision is bound to `action.inputDigest`; expiry, deny-wins,
   idempotency, step-up and quorum rules apply (`src/approvals/model.ts`,
   `src/safety/approval-contract.ts`). Silence is refusal.
4. **Sandboxed execution.** Approved/allow actions execute under the selected sandbox tier
   (`src/safety/sandbox/select.ts`, `app_server/_upstream/core/harness/sandbox.py`,
   `packages/control-plane/src/runner/sandbox.ts`). `dirgha-hostd` executes `run` actions on
   `127.0.0.1` after verifying a signed `ActionEnvelope` and records
   `containment: "none"` honestly (`crates/dirgha-hostd/src/lib.rs`, `docs/host-exec.md`).
5. **Receipt emission.** The canonical envelope is signed with Ed25519 over RFC 8785
   canonical JSON (`signReceipt`, `src/receipts/receipt.ts`); the decision receipt carries
   action id/digest, decision, reason code, policy, approvals, obligations, evidence refs,
   issuer fingerprint and per-field digests (`docs/ARCHITECTURE.md` "Data and evidence").
6. **Ledger hash chain.** Receipts are wrapped as `dirgha.receipt-chain-entry/v1` entries
   and chained (`createReceiptChain`, `verifyChain` in `src/receipts/chain.ts`); signed
   epoch checkpoints commit to the first `tree_size` entries with an RFC 6962 Merkle root
   and `previous_checkpoint_sha256` linking epochs. Parallel surfaces exist and are
   documented as not interchangeable (`src/evidence/SURFACES.md`): gateway
   `data/gateway_audit.jsonl`, Rust host `data/audit-chain.jsonl` (`AuditLedger` in
   `crates/lokahi-gate/src/lib.rs`), and the Guard decision log.
7. **Offline verification.** `verifyReceipt` / `verifyLedger` / `verifyForIngest` with a
   `TrustStore` resolver check shape, payload hash, signature, key status, replay and chain
   continuity without the service running (`src/receipts/trust-store.ts`,
   `docs/receipts.md`). CLI exit codes: `0` verified, `1` failed or `legacy-unchecked`, `2`
   usage.
8. **Witness / anchor.** `publishCheckpointAnchor` invokes an `AnchorHook`; the returned
   anchor reference is stored in the signed checkpoint and can be checked by
   `verifyLedger`'s `anchorVerifier`. This is the seam for Dirgha Witness (Hetu).

**Where Scan, TwinSight and Guard sit in the lifecycle.**

| Stage | Module | What it does | What it does not do |
|---|---|---|---|
| Pre-deploy / pre-commit stack scan | **Dirgha Scan (Arniko)** | Scans workspaces, secrets, dependencies and SBOM/VEX; emits SARIF 2.1.0 / CycloneDX / VEX; control plane ingests scan evidence (`packages/control-plane/src/scans/ingest.ts`); `onAgentOutput`/`onPreCommit` hooks block hardcoded secrets (`src/security/arniko-hooks.ts`); findings can become approval-gated, receipted Guard rule proposals (`src/security/findings-to-rule.ts`) | Does not yet feed findings into Guard decisions automatically; `dirgha scan` does not auto-propose, though `dirgha scan propose` / `dirgha scan apply` drive the approval-gated proposal path manually |
| Pre-action / runtime policy | **Dirgha Guard (Lokahi)** | Evaluates every instrumented proposal before execution: shell commands, paths, secrets in arguments, metadata/risky network targets, robot joint speed limits, S2 approval; records decisions | Pattern-based first pass; checks what an agent asks to do, not what tools return (`docs/safety.md` "Limits") |
| Computer-use verification | **TwinSight** (external) | Visual-state honesty check: paired counterfactual UI frames and dual-oracle checks establish whether a model/agent reads on-screen state; used as a CI regression gate for UI agents | Not integrated in this repository; not a runtime gate today. Planned as a verification/policy module for computer-use actions alongside the Savvy gate adapter (`createSavvyGuardAdapter` in `src/safety/guard/adapters.ts`) and the dry-run computer-use spike (`docs/computer-use-spike.md`) |
| Post-action evidence | **Receipts / Approvals / Witness** | Receipt, chain, checkpoint, offline verify, anchor | Signature proves integrity and authorship, not correctness or compliance |

## 5. Trust boundaries and threat model

| Boundary | What is enforced where | What is not covered yet |
|---|---|---|
| **Local machine / OS user** | Same-user processes are inside the trust boundary (`docs/security/OVERVIEW.md` §1). Audit keys live outside the workspace at `~/.dirgha/audit-keys/…`, workspace public key and id under `data/keys/`, trust anchors under `~/.dirgha/audit-trust/` (`docs/safety.md` "The ledger"). Default trust is trust-on-first-use; `DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY` installs an independently provisioned key. | An attacker controlling the OS account can delete or roll back both workspace and external metadata; independently provisioned keys and separately controlled checkpoint storage are required for stronger rollback guarantees. Windows ACLs are checked on first open; later drift needs operator monitoring. |
| **Desktop sidecar (Python, stdio JSON-RPC)** | Tauri `RpcBridge` scrubs launcher env before spawning the sidecar (`desktop/src-tauri/src/sidecar.rs`), mirrored by `app_server/env_scrub.py`; the sidecar owns SQLite state and session files; `app_server/_upstream/core/harness/sandbox.py` selects seatbelt/bwrap/Job Object, returning `"none"` and degrading to approval-first when unavailable (`docs/KNOWN-LIMITS.md` "Command sandbox"). | The desktop Python policy engine is a second policy implementation (`execution_security_policy.py`); policy, approval and receipt semantics are not yet unified with TS/Rust (see [`RUST-CONVERSION.md`](RUST-CONVERSION.md) §1). Windows Job Object tier gives process-tree lifetime only — no write fence and no network gate. No real `bwrap` test in `app_server/test_sandbox_probe.py` (mocks only). |
| **hostd loopback** | `dirgha-hostd` binds `127.0.0.1` only (`LOOPBACK`, `bind`, `serve` in `crates/dirgha-hostd/src/lib.rs`); verifies signed `ActionEnvelope` against registered keys, executes one action at a time, appends a BLAKE3 hash-chained receipt and declares `CONTAINMENT_NONE` (`crates/dirgha-core/src/host.rs`, `docs/host-exec.md`). `lokahi-gate` host policy/grant store refuses unnamed hosts, requires a single-use grant nonce and binds S2 approval to the host domain (`HostPolicy`, `GrantStore`, `authorize_host_action` in `crates/lokahi-gate/src/lib.rs`). | No remote transport, relay deployment, reconnect/queueing, key rotation/revocation in this slice; a dropped connection exits the daemon. No OS containment (`CONTAINMENT_NONE`). Off-machine transport is not deployed. |
| **Extension / WASM gate** | `extensions/firefox-mv3/lokahi_gate.wasm` is pinned by hash and built reproducibly in the release workflow (`docs/security/OVERVIEW.md` §7); `evaluateLokahiGateSync` fails closed on missing/invalid gate; Firefox non-GET session fetches require a complete native Rust approval object and remain denied when native verification is unavailable; the browser approval ribbon is a demo decision and does not authorize S2 (`docs/safety.md`). | WASM gate is a pattern-based first pass (`SECURITY-001` etc.); it does not see tool results. Browser-only approval is not a signature. |
| **Control plane** | Self-hostable API (`packages/control-plane/src/server.ts`, default `127.0.0.1:4100`). Auth: scrypt passwords, HttpOnly session cookie + double-submit CSRF, hashed bearer tokens, OAuth PKCE, OIDC discovery/JWKS with role mapping, SAML 2.0 service-provider SSO with XMLDSig validation and role mapping, inbound SCIM, optional TOTP MFA sealed under `DIRGHA_MASTER_KEY`; roles enforced per endpoint (`packages/control-plane/src/auth/`, `docs/security/OVERVIEW.md` §2). Approval queue defaults to 45 s, late decision `410`, signed decisions, append-only audit, built-in TOTP approval step-up proof verification (WebAuthn is injected). Policy packs `packages/control-plane/src/policies/packs.ts`; workspace keys sealed AES-256-GCM (`packages/control-plane/src/policies/keys.ts`). Org policy lock `/etc/dirgha/policy.json` / `DIRGHA_ORG_POLICY` fails closed and cannot be weakened by flags (`docs/ENTERPRISE_STACK.md` §3). | Single SQLite writer, no HA/failover ([ADR-0001](../adr/0001-single-writer-sqlite.md)); no passkey sign-in (step-up accepts password, TOTP or an env-gated WebAuthn proof; TOTP approval proofs are verified in-tree, the per-approval WebAuthn verifier is injected); SAML has no IdP-initiated SSO, single logout, encrypted assertions or SP-signed AuthnRequests; rate limiter is in-process with persisted counters; automatic retention covers expired approvals, dead sessions/invites/shares, expired single-use states and idempotency keys, closed rate-limit and lockout windows, fired timers, delivered provider-event and billing-webhook dedupe rows, terminal contact submissions, the event replay stream and the cost ledger, all journaled; traces, evidence bundles, run records, audit chains, billing orders and pilot records are retained by design; DB/volume/backups are not encrypted by the application. Pre-audit: no SOC 2 / ISO 27001 certification or third-party penetration test. |
| **External modules** (Hetu, Arniko, TwinSight, Abundance, Machine Mail, Sancho) | Separate repositories/processes, installed independently; Dirgha does not auto-install or start them (`docs/MODULES.md`). They interact only through documented adapter contracts (Guard adapter contract in `docs/GUARD.md` §4; approval inputs in `src/approvals/adapters.ts`; receipt/trust-store hooks; `AnchorHook`). Module rules merge under deny-wins and cannot weaken built-in denies. | Dirgha cannot enforce what an external module does outside the adapter boundary; no cross-repo ticket portability (Lokahi Python digest differs from Dirgha S2 digest; TS `lokahi.s2.v1` and Rust approval are not interchangeable); TwinSight is not in this tree at all; Arniko/Hetu versions drift (see `docs/MODULES.md`). |

**Accepted ADRs and their status in this tree.** [`001-dependency-pinning.md`](001-dependency-pinning.md)
(dependency pinning), [`002-mesh-security.md`](002-mesh-security.md) (libp2p mesh limits —
accepted decision, mesh module not present in this tree), [`004-trust-levels.md`](004-trust-levels.md)
(session trust-level auto-degradation — accepted ADR, no implementation path found in this
tree), [`../adr/0001-single-writer-sqlite.md`](../adr/0001-single-writer-sqlite.md),
[`../adr/0002-approval-state-machines.md`](../adr/0002-approval-state-machines.md),
[`../adr/0003-billing-mock-isolation.md`](../adr/0003-billing-mock-isolation.md).

**Threat model (what the plane is designed to stop, and how far it gets).**

| Threat | Control today | Residual |
|---|---|---|
| Prompt injection / role override in tool arguments | WASM gate content rules (SEC-001 etc.) and Guard rules screen proposals; untrusted-content defusal helpers in `crates/dirgha-core` | Gate checks proposals, not tool outputs; pattern-based first pass can miss paraphrases |
| Dangerous shell commands | WASM gate normalization + `exec-danger-force`/`exec-default` rules; sandbox bwrap/seccomp | Direct OS actions outside instrumented Dirgha paths are not covered |
| Out-of-scope file read/write | Built-in path rules (`read-outside-cwd`, `write-outside-cwd`, etc.), canonical path checks, bwrap read-only root | Same-user parent-directory replacement races; reparse-point checks reduce but do not eliminate |
| Secret exfiltration | Secret-in-argument rules, `privacy_mask_text` (limited pattern masker), built-in secret scanner, env scrub | Masker is not a comprehensive PII detector; ambient secrets in same-user processes remain reachable |
| SSRF / cloud metadata | Gate screens metadata addresses and risky network targets; bwrap denies network by default; SSRF-safe fetch for integration clients | No egress domain allowlist/proxy |
| Unapproved or replayed critical (S2) action | Ed25519 signature over exact action + timestamp + nonce; trusted approver key config; replay nonce ledger; expiry; quorum verifier available (`verifyUnifiedApproval`) and enforced on the local approval center (m-of-n votes, durable nonce ledger, durable waiter) and on the control-plane queue (m-of-n votes from SQLite, S2 ticket verification against a configured approver ring with a durable nonce ledger) | Interactive S2 prompt is single-approver; without an approver ring control-plane votes are server-signed only; TS/Rust wire formats differ |
| Tampered or truncated evidence | Signed receipts, hash chain, Merkle checkpoints, signed checkpoint chain, trust store, offline verify; Guard decision log can embed per-record receipts and a signed head pin (`count` + `head`) | Local TOFU can be defeated by same-user rollback; Guard receipts/pin exist only when a signing identity is configured; parallel ledgers not interchangeable |
| Supply-chain compromise | Lockfiles, pinned WASM hash, provenance/SBOM/cosign in release workflow, secret/skill scanners, SARIF ingest | Open advisories in `SECURITY.md` §4; `npm ignore-scripts` off; Rust crate SBOMs not generated; signed desktop installers unproven |
| Cross-tenant access | Role checks per endpoint, workspace-scoped tokens, membership demotion revocation, SCIM deprovision | One database/volume per deployment; no complete tenant-isolation proof; single writer |

## 6. Composition rules

1. **One source of truth per primitive.** Policy evaluation is owned by Guard
   (`src/safety/guard/`, `crates/lokahi-gate`); receipts by `src/receipts/`; approvals by
   `src/approvals/model.ts` + `src/safety/approval-contract.ts`; sandbox capability reporting
   by `src/safety/sandbox/capabilities.ts`; module inventory by `modules.manifest.json`
   (validated by `npm run modules:check`). A module that needs a new capability adds a rule,
   adapter or manifest entry — it does not create a second engine, receipt format or
   approval enum.
2. **Adapters, not forks.** Module-specific call shapes are translated by a `GuardAdapter`
   (`createGuardAdapter({ module, guard, log?, translate })`); module rules are ordinary
   canonical rules merged under deny-wins (`docs/GUARD.md` §4). New approval kinds extend the
   canonical `APPROVAL_KINDS` list; new evidence kinds use `dirgha.receipt/v1` with a `kind`
   matching `^[a-z][a-z0-9._-]*$` and go through the receipt adapters, never a new schema.
3. **Shared parity vectors pin cross-language behaviour.** The Rust gate and the TS WASM
   caller share `crates/lokahi-gate/tests/fixtures/parity-vectors.json`, asserted by
   `crates/lokahi-gate/tests/parity_vectors.rs` (native decision and C-ABI shape).
   Canonical receipts share `src/receipts/vectors/receipts-v1.json`. Any new implementation
   (Rust, Python, module) must pass the same vectors before it may deny or sign.
4. **Fail closed at every seam.** Missing gate → `lokahi_gate_unavailable`; invalid rule →
   `invalid_permission_rule`; audit/log write failure → `guard.audit_unavailable`; unknown
   approval state → no action; unknown sandbox tier/platform → configuration error; missing
   scanner binary → reported missing, never clean; missing `DIRGHA_MASTER_KEY` → `503
   master_key_unconfigured`; missing/malformed org policy → refuse to start.
5. **No double enforcement that can disagree.** When two implementations exist, one is
   authoritative for a given path and the other is advisory behind a flag until parity is
   proven. `RUST-CONVERSION.md` records the current duplication and the rule: run
   `lokahi-gate` advisory-only against a parity corpus before it may deny; port receipt
   verification against frozen vectors before touching legacy dialects; unify the approval
   model before building a Rust store.
6. **Contract drift is treated as a security defect.** Known drift risks from
   [`RUST-CONVERSION.md`](RUST-CONVERSION.md): two policy/approval implementations (TS/Python
   upstream), three copies of env scrub during phase 1 (with a real prefix-boundary
   divergence), two approval state machines and persistence formats, two receipt schemas
   (`dirgha.receipt/v1` vs `dirgha.host.receipt/v1`) with no single unified schema or
   cross-schema adapter despite the Rust workspace now having an RFC 8785 JCS module
   (`crates/dirgha-core/src/jcs.rs`) and shared parity vectors for canonical receipt
   verification, kind binding, trust store/clock, freshness, replay/`expected`,
   chain/Merkle/checkpoints, legacy dialects and S2 tickets (`src/receipts/vectors/`,
   `fixtures/receipts/jcs-parity-v1.json`), `desktop/src-tauri` being a separate Cargo
   workspace, and version drift for bundled/external modules (`docs/MODULES.md`). Mitigation
   for each is one shared fixture/schema tag, fail-closed input validation, a flag with
   fallback, and a parity test in CI before behaviour moves.
7. **Trust anchors stay outside the workspace.** Private signing keys live under
   `~/.dirgha/audit-keys/…`; module code never writes keys or trust metadata into the
   workspace. External modules receive public keys or `key_id` references, never private
   seeds.
8. **Composition does not grant new authority.** A module added to the plane inherits the
   same deny-wins rules and org-lock floor; built-in denies cannot be weakened by module
   rules. An external module's result (scan finding, honesty check, anchor) is evidence until
   a policy rule explicitly consumes it.

## 7. Roadmap

The remaining work is **planned** and is not claimed as shipped; Phase 1 slices that have
shipped are marked **implemented** with the remaining gap named.

### Phase 1 — unify existing primitives under one contract

- Define the cross-module gate port and evidence port (§3.1, §3.2): every allow/ask/deny
  emits a `dirgha.receipt/v1` receipt; the Guard decision log either becomes signed or is
  folded into the receipt chain; `dirgha.guard.decision-log.v1` stays readable and verified.
  **Partly implemented:** the TS Guard decision log embeds canonical `guard.decision`
  receipts when a signer is configured, supports a signed head pin, and is constructed by
  default product entry points through `createDefaultGuardDecisionLog` (signed when a local
  Dirgha ID key exists, unsigned otherwise); the cross-module gate port, native Rust gate
  receipts and folding the Guard log into the receipt chain remain planned.
- Make `verifyUnifiedApproval` the runtime quorum path for `effect: "ask"` and S2, with
  configurable `{m, n, ttlSeconds}` presets and real step-up verifiers behind
  `StepUpVerifier`; keep the 45 s single-approver preset as configuration.
  **Partly implemented:** `verifyUnifiedApproval` is the runtime verifier in the local
  approval store, durable waiter, TUI quorum prompt, SDK gate and control-plane quorum
  votes (§3.3); the TUI still defaults to the 45 s single-approver preset when no quorum is
  configured, and the in-tree step-up verifier remains a presence check for non-TOTP methods
  with TOTP verified on the control plane.
- Port canonical `dirgha.receipt/v1` verification (including RFC 8785 canonicalization) to
  `crates/dirgha-core` and run it against `src/receipts/vectors/receipts-v1.json` before any
  Rust surface signs or verifies canonical receipts.
  **Implemented (verification):** Rust now verifies canonical receipts, kind binding,
  trust-store/clock policy, freshness, replay/`expected`, chain/Merkle checkpoints, legacy
  dialects and the pure S2 ticket verifiers against the shared corpora (§3.2); schema
  unification with `dirgha.host.receipt/v1` and Rust runtime wiring remain planned.
- Add a single parity corpus for the Python desktop policy engine against the TS/Rust gate;
  keep one authoritative enforcer per path, the other advisory until parity is green.
- Gate: parity tests green, no surface emits a second receipt/approval schema, offline verify
  passes on receipts emitted by every surface.

### Phase 2 — Rust / plugin wiring

- Move the exec-environment scrub into `dirgha-core` behind the existing
  `DIRGHA_RUST_EXEC_ENV` flag with the shared fixture described in
  [`RUST-CONVERSION.md`](RUST-CONVERSION.md) §3; retire the Python fallback only after a
  release with no fallback diagnostics.
- Wire the gate and receipt ports through `crates/native-host` (stdio MCP + CLI) and
  `crates/dirgha-hostd`; run `lokahi-gate` advisory-only behind a flag with a parity corpus
  before it can deny; unify the host ledger dialect or keep an explicit adapter.
- Expose a WASM plugin boundary with pinned hashes and capability declarations so modules
  load behind the same gate contract without a new runtime.

### Phase 3 — external modules on the contract

- **Scan (Arniko) → policy input:** map SARIF/VEX findings and coverage into deterministic
  Guard obligations (e.g. high-severity finding blocks a release action), binding the
  finding fingerprint into the receipt; external `github.com/Dirgha-AI/arniko` and in-repo
  `crates/arniko-audit` share the same normalized output. First slice implemented as
  proposal-only: `src/security/findings-to-rule.ts`, exposed through `dirgha scan propose` /
  `dirgha scan apply` (approval-gated, receipted; see `docs/GUARD.md` §7). Automatic
  decision input and fingerprint binding are still open.
- **TwinSight → verification/policy module:** consume TwinSight counterfactual/dual-oracle
  results as a verification signal for computer-use actions, alongside the Savvy adapter
  (`createSavvyGuardAdapter`) and the computer-use policy boundary; honesty-check evidence
  becomes a receipted obligation, never a silent allow.
- **Witness (Hetu) → checkpoints:** implement `AnchorHook` / `anchorVerifier` against Hetu
  checkpoints and witness quorum; anchor references stay bound in signed checkpoints and
  verify offline.
- **Pay, Mail, Health:** wire the documented adapters (`createSpendAdapter`,
  `createMailAdapter`, `mailSendApprovalInput`, `sanchoTwoStepApprovalInput`)
  through the unified ports so every module action produces the same decision,
  approval and receipt trail.

## 8. Honest gaps — design vs implemented today

| Area | Implemented today | Design / planned / not covered |
|---|---|---|
| One security plane | Separate verified primitives: Guard TS engine + WASM gate, receipts TS, approvals TS, sandbox tiers, Rust gate/ledger/hostd | No single runtime contract yet; TS kernel, Python sidecar and Rust crates still run parallel policy, approval and ledger implementations (`RUST-CONVERSION.md` §1; `src/evidence/SURFACES.md`) |
| Guard ↔ WASM gate parity | Frozen 87-case cross-engine corpus (`fixtures/guard/gate-parity-v1.json`) run through the TS Guard and the pinned `lokahi_gate.wasm`; `docs/validation/evidence/gate-parity.json` records both verdicts and classifies every divergence (v1: 18 agreements, 69 named divergences, 0 real bugs, 0 gate failures) | The engines implement different policies: the WASM gate has no workspace-boundary, audit-key or default-deny rules; the C ABI carries no approval material, so every S2-critical payload denies; `SEC-007` is lexical (`.ssh/x/../id_rsa` evades it). The Guard has no content-scanning rules (injection, SSRF, exfiltration, raw secrets) |
| Gate → receipt | TS Guard decisions can embed canonical `guard.decision` receipts in the hash-chained decision log, and default product entry points construct that log through `createDefaultGuardDecisionLog` (signed when a local Dirgha ID key exists, unsigned otherwise); Ed25519 head pins (`count` + `head`) make prefix truncation detectable; the bundled WASM verdict is receipted by `enforceWasmGate` when a log is supplied; receipts exist for decisions/audit/bundles | Native Rust gate decisions do not emit canonical receipts yet; pin distribution/anchoring and one cross-module gate port are **planned** |
| Approval quorum | `verifyUnifiedApproval` m-of-n verification + presets + step-up hook; canonical record model; quorum votes in the local approval store (deny-wins, distinct approver, expiry, restart replay, durable S2 ticket-nonce ledger projected from the hash-chained log) verified on every vote; durable `ApprovalWaiter` re-verifies before proceeding; the SDK gate creates a digest-bound canonical record and re-verifies m-of-n votes before allowing an irreversible action; the interactive TUI prompt (Ink bus and readline fallback) creates the same digest-bound record when configured, lets the keypress deny only, and re-verifies before approving; control-plane queue enforces m-of-n from persisted votes and verifies S2 tickets against a configured approver ring (durable nonce ledger, ticket metadata persisted) | Without an approver ring the control-plane vote is server-signed only; the control-plane per-approval proof verifier is an injected contract (built-in TOTP approval proof verification; no in-tree WebAuthn/passkey verifier; the default hook remains a presence check for other methods); high-risk control-plane approve decisions require a fresh session step-up (password or TOTP); TS `lokahi.s2.v1` vs Rust BLAKE3 approval interchange open; control-plane decide enforces an atomic `baseVersion` compare-and-set (409 `approval_changed`, no mutation); mobile control-plane bridge implemented (prefers DTO `version`, renders `cancelled`) |
| Receipts | Canonical `dirgha.receipt/v1` TS with vectors, chain, Merkle, checkpoints, trust store; Rust canonical verification parity (JCS, receipt/kind binding, trust store/clock, freshness, replay/`expected`, chain/Merkle, legacy dialects, pure S2 ticket verifiers) against the same shared vectors; Rust `dirgha.host.receipt/v1` separate | Two receipt schemas remain (Rust host ledger and TS chain are not interchangeable; schema unification planned); Rust runtime wiring and approval store remain TS/Python; async anchor publishing and legacy audit/decision chain adapters remain TS-only; no network anchoring |
| Scan | In-repo normalizer/SARIF/VEX (`crates/arniko-audit`), secret scanner, pre-commit/agent-output hooks, control-plane SARIF/CycloneDX/OpenVEX/CSAF ingest, proposal-only findings→Guard rule path with approval gate and receipts (`src/security/findings-to-rule.ts`), exposed through `dirgha scan propose` / `dirgha scan apply` | Scan findings do not yet feed Guard decisions automatically and `dirgha scan` does not auto-propose; external Arniko version drift; not every dependency set scanned in CI |
| Red team (self-audit) | `src/redteam/`: signed scope gate (owned paths, loopback origins, sandbox fixtures; expiry and iteration/spend caps; hash-chained scope ledger), campaign orchestrator with persisted state, budget halts and one chained canonical campaign receipt per stage transition; the v1 AppSec fixture campaign runs find→prove→gate→attack→heal→re-attack→learn and its artifact verifies offline; the append-only self-modification archive records accepted upgrades and rollbacks as signed, approval-bound hash-chained receipts and verifies offline, exposed through `dirgha redteam archive list|verify|record|rollback` | No mutation engine yet; the archive records self-modifications but does not apply patches; no attack-success-rate claim yet |
| TwinSight | External workspace/repo only; not in this repository; Savvy gate adapter and dry-run computer-use spike exist in-repo | No TwinSight code, path or public URL in this repo; honesty-check integration as a policy/verification module is **planned** |
| Witness (Hetu) | `AnchorHook`, checkpoint `anchor` field, `verifyLedger` anchorVerifier, Rust `Anchor`/`verify_anchored_run` | External repo, version unknown; no concrete witness/network anchoring; hook only |
| Sandbox / exec | Linux bwrap tier verified with red-team report; seatbelt; Python Job Object lifetime-only; TS capability matrix; egress allowlist policy layer (default-deny parse/validate, per-tier `enforced`/`not-enforced`/`unavailable` reporting, matrix serialization); hostd declares `CONTAINMENT_NONE`; the Python sidecar can call `dirgha-hostd scrub-env` behind the opt-in `DIRGHA_RUST_EXEC_ENV` flag, with every failure falling back to Python and logging one reason (`app_server/env_scrub.py`); the frozen sidecar build can copy the release `dirgha-hostd` beside the sidecar executable (`DIRGHA_BUNDLE_HOSTD=1`/`auto` or a prebuilt `DIRGHA_HOSTD_BIN`, fail-closed on a missing/truncated artifact) and runtime resolution prefers that bundled copy over `PATH` — unit-tested, not yet proven end-to-end in a packaged installer (`desktop/scripts/build-sidecar.py`) | No microVM tier; no OS-level per-destination egress filtering (policy layer narrows to full deny and reports `not-enforced`; enforcement planned per tier); no egress proxy; per-session secret broker is in-process only (no external vault/KMS, no OS keyring, no rotation; durable-runner and Python sidecar paths not wired); no snapshot/restore; Windows Python sandbox does not fence writes or network; landlock-stub and windows-unavailable report unavailable |
| Control plane | Auth (password/session/bearer/OAuth/OIDC/SAML/SCIM/TOTP), RBAC, approvals (m-of-n quorum from persisted votes; S2 ticket verification for quorum votes when an approver ring is configured, with a durable nonce ledger), audit export, policy packs, org lock, persistent failed-login lockout (SQLite, fail-closed), session step-up enforced for high-risk approvals | No HA (single SQLite writer), no passkey sign-in, rate limits persisted to SQLite with a write-through in-memory fast path (single-writer; fail-closed to the in-memory limit plus a logged error on store failure), automatic batched and journaled retention for expired approvals, rotated audit exports and closed rate-limit windows only, no app-level encryption of DB/volume/backups, no retention for traces/users/policies or the retention journal |
| External modules | Manifest records presence/versions honestly; adapters/contracts documented for Mail and Sancho; Pay spend adapter wired in-repo (`src/pay`: Guard `spend` action + `spend` approval kind + canonical receipts, injected `PayRailClient`, fake client for offline tests); Mail send adapter wired in-repo (`src/mail`: Guard `network` action under `tool: "mail_send"` + `mail_send` approval kind + canonical receipts, injected `MailClient`, fake client for offline tests); approval request creation wired in-repo for both (`requestPayApproval` / `requestMailApproval`, digest-bound to the record each adapter verifies) | Modules are installed and run independently; Dirgha cannot enforce their internals; Pay live settlement and Mail live delivery are external, no real rail or mail client in this tree; adapter wiring for Health is **planned** |
| Trust model | Fail-closed defaults, TOFU audit anchors, trusted-key override, org lock | Same-OS-user attacker is inside the boundary; local TOFU can be defeated by rollback of workspace + external metadata; ADR-004 trust levels have no implementation path in this tree; ADR-002 mesh module absent |
| Compliance | Evidence an auditor can check offline; pre-audit status stated | No SOC 2 / ISO 27001 certification, no third-party penetration test, no legal-adequacy or compliance guarantee; a valid receipt proves integrity and authorship, not that a decision was wise |

Verification for this document: `node scripts/docs-truth.mjs`, `node scripts/check-doc-paths.mjs`
and `node scripts/check-public-docs.mjs` report no findings at the time of writing.
