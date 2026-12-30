# Rust conversion — phase-1 plan for hot runtime primitives

<!-- evidence: desktop/src/rpc/contract-inventory.test.ts src/receipts/__tests__/approval-s2-vectors.test.ts src/receipts/__tests__/chain-vectors.test.ts -->

**Date:** 21 December 2026 · **Scope:** as-built plan grounded in this worktree.
Every existing path cited below was checked in this worktree; planned artifacts are
marked **planned** and shown in fenced blocks so they are not mistaken for shipped files.
Numbers come from the cited evidence, not estimates. This is an internal engineering plan,
not a public capability claim.

## 1. Current boundary map

The product runs as two separate brains behind one wire contract: a **Python sidecar**
owns the desktop runtime, while a **TypeScript kernel** owns the CLI/TUI runtime. The
Rust crates exist and ship, but mostly as parallel implementations and host/MCP tools,
not as the desktop sidecar's runtime. The 128-method / 25-notification `dirgha.rpc` 1.0
contract is shared by both (`protocol/app-server.schema.json`,
[`STACK-TAXONOMY.md`](STACK-TAXONOMY.md) §3–4).

| Layer | What runs today | Where |
|---|---|---|
| Tauri shell | React UI + Rust host. `rpc_request` forwards JSON-RPC to the sidecar over stdio; also exposes `agent_cli`, `science_runs_*`, `sidecar_status`/`sidecar_restart`, diagnostics, LSP, SSO. `RpcBridge` owns launch resolution, timeouts/retry policy from `initialize`, env scrubbing and crash handling. | `desktop/src-tauri/src/lib.rs`, `desktop/src-tauri/src/sidecar.rs` |
| Python sidecar | Frozen onedir PyInstaller bundle named `deepcode-app-server` (resolved from `DIRGHA_APP_SERVER_PATH`, Tauri resource `app-server/`, or a debug source virtualenv). Production default `enable_upstream=True`: **24** Dirgha-local handlers (artifacts, browser proofs, plugins, checkpoints, editor completion, git hunk/worktree/branch/PR, savvy, telemetry consent, workflow/start) stay in `AppServer`, and the **70** previously delegated methods are implemented in `app_server/rpc/` over the vendored core services; `initialize`/`shutdown` still delegate to the pinned upstream runtime. | `app_server/server.py`, `app_server/rpc/`, `app_server/upstream.py`, `desktop/scripts/build-sidecar.py`, `desktop/scripts/prepare-sidecar.mjs` |
| Sidecar state | Pinned upstream application with SQLite at `<state>/deepcode.sqlite3` and JSONL sessions under `<state>/deepcode-home/sessions`; `<state>` resolves to the per-user data directory (`${XDG_DATA_HOME:-~/.local/share}/ai.dirgha.desktop/state` on Linux) via `app_server/state_dir.py`, with `DIRGHA_STATE_DIR` / `DIRGHA_ARTIFACT_DIR` overrides and a dev-checkout `.dirgha` fallback; single-writer SQLite on one host (`docs/KNOWN-LIMITS.md`). | `app_server/state_dir.py`, `app_server/_upstream/app_server/connection.py`, `app_server/_upstream/core/persistence/database.py`, `app_server/_upstream/core/sessions/store.py` |
| Sidecar ↔ Rust bridge | `KernelClient` can spawn `dirgha-native-host --mcp` over stdio JSON-RPC and call `tools/call` (currently used by `WorkflowRunner` for `dirgha_gate_check`), falling back to the local renderer when the binary is absent. `main()` also scrubs AppImage launcher env before serving. | `app_server/kernel.py`, `app_server/workflow.py`, `app_server/env_scrub.py`, `app_server/server.py` |
| TypeScript kernel | Separate agent loop / goal loop / action pipeline / event stream and SSE provider adapters used by CLI/TUI surfaces. | `src/kernel/agent-loop.ts`, `src/kernel/goal-loop.ts`, `src/kernel/action-pipeline.ts`, `src/kernel/event-stream.ts`, `src/providers/http.ts` |
| Governance today | Two runtimes, two policy/approval implementations: TS `src/safety/policy.ts` + WASM `lokahi-gate` + TS approvals JSONL store + TS receipts chain; Python upstream `execution_security_policy.py` + `harness/policy.py` + SQLite `ApprovalService`. Rust has the `lokahi-gate` WASM gate, the host receipt ledger and canonical `dirgha.receipt/v1` verification parity in `dirgha-core` (JCS, trust store, chain/Merkle, legacy dialects and the two pure S2 ticket verifiers). | `src/safety/policy.ts`, `src/approvals/model.ts`, `src/receipts/chain.ts`, `app_server/_upstream/core/application/execution_security_policy.py`, `app_server/_upstream/core/application/approval_service.py`, `crates/lokahi-gate/src/lib.rs`, `crates/dirgha-hostd/src/lib.rs`, `crates/dirgha-core/src/receipt.rs` |
| Rust workspace | 13 crates: `dirgha-core` (core types, host receipt chain, segment anchors, canonical `dirgha.receipt/v1` verification, JCS, trust store, chain/Merkle, legacy dialects, pure S2 ticket verifiers), `lokahi-gate` (safety gate + audit ledger, WASM C-ABI), `arniko-audit` (scanner/SARIF/VEX), `memory-mgp` (memory/vault/trace), `llm-router` (non-streaming provider cascade + PrivacyFlow masking), `agent-loop` (bounded turn stepper + session event log), `flywheel-engine`, `dtrack-rs`, `native-host` (stdio MCP daemon + CLI), `dirgha-cluster`, `dirgha-hostd` (loopback action execution + receipt ledger), `dirgha-channel`, `dirgha-relay`. | `Cargo.toml`, `crates/*/Cargo.toml`, `crates/native-host/src/main.rs`, `crates/dirgha-core/src/host.rs`, `crates/dirgha-core/src/receipt.rs` |
| CI | Existing `rust` job runs `cargo test --workspace` on Ubuntu/Windows/macOS and builds `native-host` release; `wasm` job builds `lokahi_gate.wasm`; `app-server-python` job runs `app_server.test_env_scrub` and `app_server.test_sandbox_probe`; desktop native e2e is a separate workflow. | `.github/workflows/ci-heavy.yml`, `.github/workflows/desktop-native.yml` |

### Measured memory baseline (single Linux host, 21 Dec 2026)

From [`desktop/evidence/perf/README.md`](../../desktop/evidence/perf/README.md):

| State | Total | Sidecar (`deepcode-app-server`) | Tauri binary | WebKit processes |
|---|---|---|---|---|
| Idle session | ~471 MB | **86 MB** | 148 MB | WebKitWebProcess 188 MB, WebKitNetworkProcess 49 MB |
| Active model session | ~520–576 MB | **105–112 MB** | 150–167 MB | WebKitWebProcess 225–248 MB, WebKitNetworkProcess 39–49 MB |

The same evidence records idle CPU ~0% (memory-bound, not CPU-bound) and states plainly
that these are single-session numbers, not a bound. Budget targets are idle ≤250 MB and
active ≤350 MB; they are targets, not current results. A 25 Dec 2026 re-measurement on the
dock device (hosted-gate launch, stdio stub sidecar excluded, WebKitGTK 2.54.5) measured
193.9–207.3 MB idle after `desktop/src-tauri/src/lib.rs` skipped GL probing on X11 hosts
without a DRM render node, down from 235.1 MB on the same harness; WebKitGTK 2.52
(Ubuntu 26.04) keeps EGL and disables accelerated compositing instead because 2.52 aborts
the web process when EGL is unavailable. The full tree with the Python sidecar was
286.6 MB (sidecar 97.2 MB). The 21 Dec host was not re-measured, so the memory ratchet
records the 21 Dec cost (471/576 MB) in `desktop/evidence/perf/memory-budget.json` and runs
in `.github/workflows/desktop-memory.yml` on a hosted `ubuntu-latest` runner, which builds
the binary, launches it under `xvfb-run` with the stdio stub sidecar and measures the live
tree; it gates regressions past that baseline, not the targets.

## 2. Candidate primitives, ranked by readiness and leverage

"Readiness" means: does a tested Rust implementation exist for the same semantics, and
is the current behaviour pinned by tests/vectors? "Leverage" means: how often the path
runs and how much sidecar/runtime surface it could eventually remove. A crate existing is
not the same as the desktop runtime using it.

| Rank | Primitive | Existing Rust target(s) | Current owner(s) | Readiness | Leverage |
|---|---|---|---|---|---|
| 1 | **Sandbox / exec env** | `dirgha-core` (`crates/dirgha-core/src/exec_env.rs`, the single Rust env-policy implementation), `dirgha-hostd` (`scrub-env` JSON CLI), `native-host` (stdio surface), `desktop/src-tauri/src/sidecar.rs` (applies the shared delta). Sandbox backends would later target `dirgha-hostd` / `lokahi-gate`. | Launcher env scrub has one Rust implementation (`dirgha_core::exec_env`, delta contract pinned by `fixtures/exec-env/launcher-scrub-v1.json`). The Tauri host depends on `dirgha-core` by path and applies that delta; the Python sidecar checks itself against `dirgha-hostd scrub-env` behind `DIRGHA_RUST_EXEC_ENV` (default off) and keeps `app_server/env_scrub.py` as the fallback (fixture test in `app_server/test_env_scrub.py`). Sandboxing lives in TS `src/safety/sandbox/` and Python `app_server/_upstream/core/harness/sandbox.py`; `dirgha-hostd` honestly declares `CONTAINMENT_NONE`. | **Env scrub: mature** (one Rust implementation, shared fixture across Rust module, Tauri and Python; the Python consumer switch is opt-in). **Full sandbox: not mature in Rust** (no Rust bwrap/Seatbelt/Landlock/Windows backend crate). | Medium: runs at every sidecar launch and every child spawn; small code, but creates the Rust↔Python seam. |
| 2 | **Policy decision** | `lokahi-gate` (gate + signed audit ledger + WASM C-ABI), `native-host` (`dirgha_gate_check` tool already exists). | Rust gate is consumed by TS via `extensions/firefox-mv3/lokahi_gate.wasm` (`src/safety/policy.ts` `evaluateLokahiGateSync`) and has 39 unit tests in `crates/lokahi-gate/src/lib.rs`. Desktop policy is still Python: `execution_security_policy.py`, `harness/policy.py`, `harness/permissions.py`, `harness/exec_policy.py`, `harness/command_guard.py`; TS rules live in `src/safety/permission-rules.ts`. | **Gate mature; policy decision not unified.** Rust gate and Python permission engine are different rule systems with different inputs. The shared policy-decision contract and advisory parity corpus landed in phase-2 slice 1 (see below); the engines still implement different rule sets. | High: evaluated before every tool call; needed for the "one approval model" goal. |
| 3 | **Receipt chain / ledger** | `dirgha-core` (receipt chain `dirgha.host.receipt/v1`, segment anchors, RFC 8785 JCS, canonical `dirgha.receipt/v1` verification with kind binding, trust-store ingestion/resolver, clock and freshness policy, replay/`expected`, chain/Merkle/checkpoints, legacy dialects and pure S2 ticket verifiers), `dirgha-hostd` (append-only fsynced ledger), `native-host`. | TS `src/receipts/` is mature for `dirgha.receipt/v1` with chain, Merkle checkpoints, trust store and frozen vectors (`src/receipts/vectors/receipts-v1.json`, `src/receipts/__tests__/vectors.test.ts`). Rust verifies its own `dirgha.host.receipt/v1` schema (`crates/dirgha-core/src/host.rs`) and has parity for the canonical `dirgha.receipt/v1` envelope, JCS, kind/payload markers, trust store, key clock, freshness, replay/`expected`, chain/Merkle checkpoints, legacy dialects and S2 ticket verifiers against shared frozen corpora. | **Mature separately, not unified.** Different schemas. Cross-language parity corpora cover JCS, canonical receipts, kind binding, trust store, clock, freshness, chain/Merkle, replay/`expected`, legacy dialects and S2 tickets; the host schema, async anchor publishing, legacy audit/decision chain adapters and legacy replay token shapes remain TS-only, and schema unification is not done. | Medium-high: offline verification without Node/Python and one chain across surfaces. |
| 4 | **Approvals state** | `lokahi-gate` (S2 approval tickets/grants, `GrantStore`), `dirgha-core` (S2 action digests plus Rust mirrors of `verifyS2ApprovalToken` and `verifyVoteTicket`). No Rust runtime approval store. | TS `src/approvals/model.ts` + `src/approvals/store.ts` (JSONL hash-chained queue, statuses `pending/approved/denied/expired/cancelled`). Python upstream `domain/approval.py` + `application/approval_service.py` (SQLite, statuses `pending/approved_once/approved_session/denied/cancelled/expired`; desktop `approval/respond` is implemented locally in `app_server/rpc/` over that service). | **Not mature.** Two divergent state machines and persistence formats; Rust covers S2 gate tickets and the two pure S2 ticket verifiers against a shared corpus (first slice below), not the runtime queue. | High for the unified-approvals goal, but requires model unification first. |
| 5 | **Session / turn store** | `agent-loop` (bounded turn stepper + `SessionEvent` log, only referenced by `crates/native-host/Cargo.toml`), `dirgha-core`. Root `Cargo.toml` declares no SQLite dependency. | Python upstream SQLite single-writer (`persistence/database.py`, `migrations.py`, `execution_repository.py`, `thread_repository.py`) plus JSONL session store (`sessions/store.py`); TS kernel has its own event stream and goal state (`src/kernel/event-stream.ts`, `src/kernel/goal-loop.ts`). | **Not mature.** Rust `agent-loop` is a standalone stepper, not the desktop store; schema/migrations are Python-only. | Very high (hot writes, largest runtime surface) and highest risk. |
| 6 | **Provider streaming** | `llm-router` (+ `agent-loop`). | TS `src/providers/http.ts` (`streamSSE`) and provider adapters; Python upstream `providers/openai_compat.py`, `providers/anthropic.py` with idle timeout; OAuth/credentials/catalogue also Python/TS. Rust `llm-router` dispatches non-streaming HTTP chat (`"stream": false` in `crates/llm-router/src/lib.rs`) plus PrivacyFlow masking and cascade selection. | **Not mature.** No Rust SSE streaming adapter or provider parity corpus. | High (hot per turn), but the largest surface: catalogues, OAuth, retries, tool-call streaming, compat quirks. |

**Reading the ranking honestly:** #1 is first because its semantics are already frozen by
two implementations and their tests, so a parity harness can prove equivalence before any
behaviour moves. #2 and #3 have more leverage but need contract work first. #4–#6 should
not be started until the parity/flag/packaging seam from #1 exists.

### Rank 2 first slice: Guard gate parity (22 December 2026)

The cross-engine corpus from `#344` gained its third decision surface: the native
Rust gate. This slice moves no decision; it records where the Rust engine, the pinned
WASM build and the TypeScript Guard agree, and names every disagreement.

| Piece | Status | Where |
| --- | --- | --- |
| Corpus | **Frozen** — 87 cases, no expected verdicts, each case declares which engine implements the policy | `fixtures/guard/gate-parity-v1.json` |
| Rust runner | **Implemented** — reads the corpus and the committed WASM verdicts, evaluates each case with `evaluate_proposal`, classifies agreement | `crates/lokahi-gate/tests/gate_parity.rs` |
| Adapter | **C-ABI shape** — `payload = target`, S2 flag selects `S2HardwareOrCritical` / `S1Simulation`, no approval material, no kinematics; exactly what `lokahi_c_abi_evaluate_utf8` builds and therefore what `evaluateLokahiGateSync` exercises | `crates/lokahi-gate/src/lib.rs`, `src/safety/policy.ts` |
| Call-validation layer | **Modelled, not reimplemented** — the bridge's `validateCall` and tool allowlist (`guard.unknown_tool`) are accounted for only when explaining a divergence | `src/safety/guard/wasm-gate.ts` |
| Evidence | **Implemented** — 87 cases: 85 agreements (42 allow, 43 deny), 2 disagreements, 0 engine divergences; both disagreements are bridge-only (`wasm_bridge_call_validation` on an unknown action, `wasm_tool_allowlist` on an unknown MCP tool) | `docs/validation/evidence/gate-parity-rust.json` |
| Corpus pin | **Cross-language** — the Rust RFC 8785 JCS digest equals the TS runner's `corpus.sha256` | `crates/dirgha-core/src/jcs.rs` |
| Regeneration | **Documented** — `UPDATE_GATE_PARITY_RUST=1 cargo test -p lokahi-gate --test gate_parity` | test header, `docs/GUARD.md` §6 |
| CI | **Rust job only** — `cargo test --workspace`; the docs-freeze job has no cargo, so it cannot check the Rust artifact | `.github/workflows/ci-heavy.yml` |
| Policy unification | **Not in scope** — the Rust gate implements content, S2 and RULE-19 tool-policy rules, not the Guard's workspace-boundary or audit-credential rules | `crates/lokahi-gate/`, `src/safety/guard/` |

The comparison is pinned to real verdicts, not a table: the test asserts
`exec.rm-root` denies with `SEC-008`, `read.prompt-injection` denies with `SEC-001`,
`read.inside-relative` allows with `Lokahi-18-PASS`, and `boundary.critical-read` denies
with `RULE-18-S2-HARDWARE-GATE`, and that the corpus contains both allow and deny
outcomes.

### Rank 2 second slice: policy decision contract, advisory-only (24 December 2026)

Phase-2 slice 1 of §5 item 1. This slice defines the input/decision contract shared by
`lokahi-gate` and the Python permission engine, then runs `lokahi-gate` advisory-only
behind an off-by-default flag with a frozen parity corpus. No decision changes by
default; the full contract is in
[POLICY-DECISION-CONTRACT.md](POLICY-DECISION-CONTRACT.md).

| Piece | Status | Where |
| --- | --- | --- |
| Contract document | **Implemented** — input `dirgha.policy-decision.request/v1`, decision `dirgha.policy-decision/v1`, target derivation, engine mapping, advisory flag, corpus classes, honest limits, rollback | `docs/architecture/POLICY-DECISION-CONTRACT.md` |
| JSON Schema | **Implemented** — draft 2020-12, `$defs.request` / `$defs.decision`, unknown fields rejected | `specs/POLICY_DECISION_SCHEMA.json` |
| Rust types and evaluator | **Implemented** — `PolicyDecisionRequest` / `PolicyDecision` / `PolicyEffect`, `evaluate_policy_decision` and `evaluate_policy_decision_json`; maps `GateVerdict` to allow/ask/deny (the advisory slice runs with `ToolPolicy::allow_all()`, content/S2 rules only) and always emits `advisory: true` | `crates/lokahi-gate/src/policy_decision.rs` |
| One-shot CLI seam | **Implemented** — `dirgha-hostd policy-decision` reads a request on stdin, writes a decision on stdout, exits 2 with error JSON on malformed input | `crates/dirgha-hostd/src/main.rs`, `crates/dirgha-hostd/tests/policy_decision.rs` |
| Python contract module | **Implemented** — request/decision dataclasses, `parse_request`, `engine_from_request`, `python_decision_for_request`, `request_from_engine`, advisory client and sink | `app_server/policy_decision.py` |
| Python engine rule ids | **Implemented (additive)** — `PermissionEngine.evaluate_detailed` returns the deciding rule id; `evaluate` and `evaluate_tool` keep their `(decision, reason)` return values | `app_server/_upstream/core/harness/permissions.py`, `app_server/_upstream/PROVENANCE.json` |
| Advisory flag | **Implemented, off by default** — `DIRGHA_RUST_POLICY_DECISION`; when on, `build_permission_engine` attaches the advisory evaluator, which records the Rust decision and never changes the Python decision; any failure is logged and ignored | `app_server/_upstream/core/harness/policy.py`, `app_server/policy_decision.py` |
| Frozen parity corpus | **Implemented** — 72 cases across reads, exec, writes, network, boundary and defaults; each case declares `scope` (`shared`, `rust`, `python`, `composed`); no expected verdicts stored | `fixtures/policy-decision/parity-v1.json` |
| Python runner and evidence | **Implemented** — evaluates the corpus with the Python engine, pins the corpus by JCS SHA-256, renders `docs/validation/evidence/policy-decision-parity-python.json`, cross-checks the Rust artifact, and tests the advisory flag with stub binaries | `app_server/test_policy_decision.py` |
| Rust runner and evidence | **Implemented** — evaluates the corpus with `evaluate_policy_decision`, compares against the Python evidence, classifies parity, renders `docs/validation/evidence/policy-decision-parity-rust.json` | `crates/lokahi-gate/tests/policy_decision_parity.rs` |
| CI | **Implemented** — `cargo test --workspace` runs the Rust parity and CLI tests; the `app-server-python` job runs `app_server.test_policy_decision` | `.github/workflows/ci-heavy.yml` |
| Enforcement | **Not in scope** — `lokahi-gate` cannot deny yet; the corpus names the Python-only boundaries (`sensitive_path`, `read_only_preset`, `permission_rule`, `mode_default`, `hook_config`, `user_settings_path`, `approval_policy_never`, MCP origin gate) that must close before it can | `docs/architecture/POLICY-DECISION-CONTRACT.md` §6 |

### Rank 3 first slice: JCS canonicalization parity (22 December 2026)

The first receipt slice is canonicalization plus shared parity vectors, not schema
unification: `dirgha.receipt/v1` (TS) and `dirgha.host.receipt/v1` (Rust) stay separate
schemas. The TS side canonicalizes with `canonicalizeJcs` in `src/evidence/canonical.ts`
(re-exported by `src/receipts/canonical.ts`); the Rust side now has a mirror.

| Piece | Status | Where |
|---|---|---|
| Rust RFC 8785 JCS module | **Implemented** — strings (RFC escaping), binary64 numbers via ECMAScript `Number::toString`, UTF-16 key ordering, arrays, literals; non-finite numbers fail closed | `crates/dirgha-core/src/jcs.rs`, re-exported as `canonicalize_jcs` / `JcsError` |
| Canonical receipt digest helper | **Implemented** — `sha256(JCS(receipt JSON without the signature))`, additive: the existing BLAKE3 chain hash is unchanged | `Receipt::canonical_digest` in `crates/dirgha-core/src/host.rs` |
| Shared parity vectors | **Implemented** — 29 vectors (input -> canonical string + SHA-256), consumed by both languages; includes all 32 C0 controls, mixed quote/backslash/control strings, C0 object keys and passthrough cases | `fixtures/receipts/jcs-parity-v1.json` |
| Rust vector test | **Implemented** — every vector canonicalizes and digests identically, plus canonical-form idempotence | `crates/dirgha-core/tests/jcs_parity.rs` |
| TS vector test | **Implemented** — same vectors through the TS canonicalizer, plus explicit RFC 8785 §3.2.2.2 escaping assertions (C0 controls, quote/backslash, lone surrogates) | `src/receipts/__tests__/jcs-parity.test.ts` |
| Correctly rounded float parsing | **Implemented** for `dirgha-core` — `serde_json` `float_roundtrip`; the default parser is not correctly rounded (one ULP off on e.g. `333333333.33333329`) and would break cross-language canonicalization | `crates/dirgha-core/Cargo.toml` |
| String escaping aligned to RFC 8785 | **Implemented** (22 December 2026) — the audit found the documented premise inverted: RFC 8785 §3.2.2.2 *mandates* the short forms `\b \t \n \f \r` and lowercase `\u00xx` only for the remaining C0 controls. TS `JSON.stringify` already matched the RFC; the Rust side escaped all C0 controls as `\u00xx`. TS escaping is now explicit (same bytes, lone surrogates rejected) and Rust follows the RFC, so both agree byte-for-byte on the shared corpus | `src/evidence/canonical.ts`, `crates/dirgha-core/src/jcs.rs` |
| `dirgha.receipt/v1` verification in Rust | **Implemented** in the second slice below | `crates/dirgha-core/src/receipt.rs` |
| Schema unification | **Not in scope** — separate schemas are the honest state | `docs/receipts.md`, `crates/dirgha-core/src/host.rs` |

### Rank 3 second slice: `dirgha.receipt/v1` verification (22 December 2026)

The second slice verifies the canonical receipt envelope offline in Rust
against the same frozen corpus the TS suite consumes. It does not touch the
legacy dialects, the trust-store document format or the chain.

| Piece | Status | Where |
|---|---|---|
| Canonical receipt verifier | **Implemented** — exact nine-field set, schema/algorithm/kind/nonce/hex shapes, `payload_sha256 == sha256(JCS(payload))`, and Ed25519 over `JCS(receipt without signature)`; fails closed with TS-compatible reason names | `crates/dirgha-core/src/receipt.rs`, re-exported as `verify_canonical_receipt` / `verify_canonical_receipt_json` / `ReceiptError` |
| Key resolution | **Implemented as a caller input** — `ReceiptKeyRecord` slice (`active` / `revoked`); no embedded-key fallback, revoked keys fail with `key_revoked` | `crates/dirgha-core/src/receipt.rs` |
| Strict base64 | **Implemented** — dependency-free mirror of `decodeBase64Strict` (padding required, canonical encoding) | `crates/dirgha-core/src/receipt.rs` |
| Frozen-vector test | **Implemented** — consumes `src/receipts/vectors/receipts-v1.json`: 5 canonical ingest expectations, 7 canonical receipts, payload-digest parity, adapter receipts and field-order semantics | `crates/dirgha-core/tests/receipt_vectors.rs` |
| TS receipt test | **Unchanged** — the corpus needed no new vectors, so the TS suite still consumes the same file | `src/receipts/__tests__/vectors.test.ts` |
| Legacy dialects (`labs`, `contextdesk`, `core`) | **Implemented** in the ninth slice below — embedded-key trust, labs hash binding, Ed25519/HMAC/unsigned core schemes and the strict `ingest` profile verify in Rust with the same reason strings | `crates/dirgha-core/src/receipt_legacy.rs` |
| Trust-store document ingestion | **Implemented in the third slice below** — Rust parses `dirgha.trust-store/v1` documents and exposes the same in-memory resolver surface | `crates/dirgha-core/src/trust_store.rs` |
| Kind registry (`kind_payload_mismatch`, summaries) | **Implemented in the third slice below** — Rust enforces the same registered kinds and payload markers and mirrors kind summaries | `crates/dirgha-core/src/receipt_kind.rs` |
| Chain, Merkle checkpoints | **Implemented in the seventh slice below** | `crates/dirgha-core/src/chain.rs`, `crates/dirgha-core/src/merkle.rs` |
| Replay guard, `expected` binding | **Implemented in the eighth slice below** | `crates/dirgha-core/src/receipt.rs` |

### Rank 3 third slice: kind binding and trust-store ingestion (22 December 2026)

The third slice closes two gaps the second slice named: Rust now enforces the
kind/payload marker binding the TS registry defines, and parses
`dirgha.trust-store/v1` documents itself. Both are proven against shared frozen
corpora that the TS suite also consumes, so parity is a test result rather than
a claim.

| Piece | Status | Where |
|---|---|---|
| Kind registry and payload markers | **Implemented** — the same 16 kinds and marker predicates as `src/receipts/kinds.ts`; registered kinds whose payload lacks the marker fail closed with `kind_payload_mismatch`, summary-only kinds stay signature-only | `crates/dirgha-core/src/receipt_kind.rs`, re-exported as `receipt_kind_binding_error` / `is_known_receipt_kind` / `summarize_receipt_kind` |
| Kind-aware verification | **Implemented** — the binding check runs after the signature, matching TS order; `VerifiedReceipt` now carries `kind` and `kind_known`; unregistered kinds verify signature-only and report `kind_known: false` | `crates/dirgha-core/src/receipt.rs` |
| Kind-specific summaries | **Implemented** — same titles, picked fields and `rule_count` / `target_count` derivations; no secret material copied | `crates/dirgha-core/src/receipt_kind.rs` |
| Shared kind-binding corpus | **Implemented** — 18 vectors signed by the TS signer with test-only seed material: every registered kind, a correctly signed kind/payload mismatch and an unregistered kind | `src/receipts/vectors/receipt-kind-binding-v1.json` |
| Rust corpus test | **Implemented** — consumes the corpus through the Rust trust-store parser and matches every frozen verdict, including `kind_known` | `crates/dirgha-core/tests/receipt_kind_vectors.rs` |
| TS corpus test | **Implemented** — same file, same expected verdicts, plus registry coverage and binding checks | `src/receipts/__tests__/kind-binding-vectors.test.ts` |
| Trust-store document ingestion | **Implemented (minimal)** — `dirgha.trust-store/v1` parsing with the TS failure rules: document/key field sets, schema, `Ed25519`, `active`/`revoked`, strict base64 → 32 bytes, optional string/null metadata, duplicate `key_id` and duplicate public-key rejection | `crates/dirgha-core/src/trust_store.rs`, re-exported as `parse_trust_store_document` / `parse_trust_store_json` / `TrustStoreError` |
| Trust-store resolver surface and policy | **Implemented in the fourth slice below** — in-memory `TrustStore`, lookup by id and public key, active/revoked listing, add/revoke round-trip, fingerprints and the `unknown_key_id` / `key_revoked` resolver policy | `crates/dirgha-core/src/trust_store.rs` |
| Legacy dialects (`labs`, `contextdesk`, `core`) | **Implemented** in the ninth slice below — embedded-key trust, labs hash binding, Ed25519/HMAC/unsigned core schemes and the strict `ingest` profile verify in Rust with the same reason strings | `crates/dirgha-core/src/receipt_legacy.rs` |
| Chain, Merkle checkpoints | **Implemented in the seventh slice below** | `crates/dirgha-core/src/chain.rs`, `crates/dirgha-core/src/merkle.rs` |
| Replay guard, `expected` binding | **Implemented in the eighth slice below** | `crates/dirgha-core/src/receipt.rs` |


### Rank 3 fourth slice: trust-store resolver, rotation and clock policy (22 December 2026)

The fourth slice closes the resolver gap the third slice named. The honest
finding first: **TS has no clock policy.** `TrustStore` parses `not_before` /
`revoked_at` and carries them on the record, but `verifyEd25519WithTrust` never
compares them to a clock — `status: "revoked"` alone rejects a key, and a future
`not_before` does not block one. Rust matches that behaviour exactly instead of
inventing a stricter rule that would make the two engines disagree.

| Piece | Status | Where |
|---|---|---|
| In-memory `TrustStore` | **Implemented** — `from_document` / `from_json`, `lookup`, `find_by_public_key`, `keys`, `active_keys`, `revoked_keys`, `records` | `crates/dirgha-core/src/trust_store.rs` |
| Resolver policy | **Implemented** — `resolve(key_id)` returns the record or a named `unknown_key_id` / `key_revoked`; the parser only admits Ed25519, so no algorithm branch can be reached | `crates/dirgha-core/src/trust_store.rs`, re-exported as `TrustStore` / `TrustResolveError` |
| Rotation helpers | **Implemented (pure)** — `add_key` and `revoke` with the same duplicate rejection as the parser; `to_document` round-trips, `fingerprint` returns `key:sha256:<hex>` of the raw 32 bytes | `crates/dirgha-core/src/trust_store.rs` |
| Clock / `not_before` policy | **Superseded by the fifth slice** — this slice carried and exposed the metadata only; the fifth slice adds the shared enforced policy | `src/receipts/trust-store.ts`, `crates/dirgha-core/src/trust_store.rs` |
| Rotation *scheduling*, key discovery, network resolvers | **Remains out of scope** — no scheduler, no remote fetch, no auto-rotation in either engine; TS `revoke` defaults `revoked_at` to the wall clock while Rust takes the timestamp as a parameter so the function stays pure | `src/receipts/trust-store.ts` |
| Stable error codes | **Implemented on both sides** — `TrustStoreError.code` (TS, derived from the message) and `TrustStoreError::code()` (Rust) share 18 strings so one corpus asserts identical rejections | `src/receipts/trust-store.ts`, `crates/dirgha-core/src/trust_store.rs` |
| Shared trust corpus | **Implemented** — 6 signed receipts (active, rotated, revoked, unknown id, future `not_before`, tampered signature), 17 malformed stores and a rotation block, signed with test-only seeds | `src/receipts/vectors/receipt-trust-v1.json` |
| Rust corpus test | **Implemented** — parses the store, matches every verdict, exercises the resolver policy, all error codes and the rotation round trip | `crates/dirgha-core/tests/receipt_trust_vectors.rs` |
| TS corpus test | **Implemented** — same file and verdicts through `verifyReceipt` and `verifyForIngest`, plus codes, rotation and a deterministic regeneration check (`GEN_RECEIPT_TRUST_VECTORS=1`) | `src/receipts/__tests__/trust-vectors.test.ts` |
| Key-id padding parity fix | **Implemented** — Rust validated a trimmed `key_id` but stored the trimmed value; TS stores it verbatim. Rust now validates on the trimmed form and stores the raw string, so a padded id can never shadow the canonical one | `crates/dirgha-core/src/trust_store.rs` |
| Legacy dialects | **Implemented in the ninth slice below** — embedded-key trust, labs hash binding, Ed25519/HMAC/unsigned core schemes and the strict `ingest` profile verify in Rust | `crates/dirgha-core/src/receipt_legacy.rs` |
| Replay guard, `expected` binding | **Implemented in the eighth slice below** | `crates/dirgha-core/src/receipt.rs` |

### Rank 3 fifth slice: shared key clock policy (22 December 2026)

The fourth slice named the remaining gap: neither engine compared
`not_before` / `revoked_at` to a clock. This slice closes it in both engines
with one contract, one injectable clock and one shared corpus. The behaviour
change is deliberate and documented: a key whose `not_before` is in the future
now fails closed (`key_not_yet_valid`) instead of verifying.

| Piece | Status | Where |
|---|---|---|
| Contract | **Implemented** — `status: "revoked"` is authoritative; otherwise `revoked_at <= clock` is `key_revoked`, `not_before > clock` is `key_not_yet_valid`, malformed metadata is `invalid_key_timestamp`, malformed clock is `invalid_clock`; equality is valid at `not_before` and revoked at `revoked_at`; no timestamps means unchanged | `docs/receipts.md` §"Key clock policy" |
| Timestamp parser | **Implemented in both languages** — RFC 3339 `YYYY-MM-DDTHH:MM:SS[.frac]` with a `Z` or `±HH:MM` offset, parsed to integer microseconds (fraction truncated to 6 digits), strict date ranges, no dependency added | `parseTimestampMicros` in `src/receipts/trust-store.ts`, `parse_timestamp_micros` in `crates/dirgha-core/src/receipt.rs` |
| TS enforcement | **Implemented** — `now` option on `ReceiptVerifyOptions` / `SignatureTrustOptions`; applied in `verifyEd25519WithTrust`, the embedded-key resolver path, the core resolver path and the legacy decision adapter; default clock is the wall clock, tests inject | `src/receipts/receipt.ts`, `src/receipts/adapters.ts` |
| Rust enforcement | **Implemented** — `ReceiptKeyRecord` now carries `not_before` / `revoked_at`, `verify_canonical_receipt_with_clock` / `_json_with_clock` take an injected clock, `key_clock_error` is the shared precedence helper, and `TrustStore::resolve_at` applies the same policy | `crates/dirgha-core/src/receipt.rs`, `crates/dirgha-core/src/trust_store.rs` |
| Shared clock corpus | **Implemented** — 14 signed receipts and 6 alternative-clock cases (boundary equality, fractional, offset, earlier clock, invalid text/month), signed with test-only seeds | `src/receipts/vectors/receipt-trust-clock-v1.json` |
| TS corpus test | **Implemented** — every verdict through `verifyReceipt` and `verifyForIngest`, plus parser unit checks and deterministic regeneration (`GEN_RECEIPT_TRUST_CLOCK_VECTORS=1`) | `src/receipts/__tests__/trust-clock-vectors.test.ts` |
| Rust corpus test | **Implemented** — same file, same verdicts through the clock-aware verifier and `resolve_at`, plus the parser cases | `crates/dirgha-core/tests/receipt_trust_clock_vectors.rs` |
| Trust corpus update | **Implemented** — `receipt-trust-v1.json` now carries a frozen clock and expects `key_not_yet_valid` for the future `not_before` receipt (renamed from `future_not_before_ok`) | `src/receipts/vectors/receipt-trust-v1.json`, both trust corpus suites |
| Receipt `issued_at` freshness | **Closed by the sixth slice** — the fifth slice's key policy covered key validity only; the sixth adds the opt-in receipt age policy | `src/receipts/freshness.ts`, `crates/dirgha-core/src/receipt.rs` |
| Rotation *scheduling*, revocation propagation | **Remains out of scope** — no scheduler, no network refresh, no push-based revocation; both engines enforce only locally supplied key metadata | `src/receipts/trust-store.ts`, `crates/dirgha-core/src/trust_store.rs` |

### Rank 3 sixth slice: receipt `issued_at` freshness policy (22 December 2026)

The fifth slice named the remaining gap honestly: the clock policy covered key
validity only, and a receipt's own `issued_at` was never compared to a clock, so
a signed receipt stayed replayable forever. This slice adds one opt-in,
deterministic freshness policy to both engines, reusing the fifth slice's
injectable clock and microsecond parser. Leaving the max age unset is the
default and changes nothing; configuring it is what buys replay/freshness
protection.

| Piece | Status | Where |
|---|---|---|
| Contract | **Implemented** — `maxAgeSeconds` / `max_age_seconds` is opt-in; with it set, age > max is `receipt_expired` (equality is fresh), `issued_at` ahead of the clock beyond `futureSkewSeconds` (default `0`) is `receipt_not_yet_valid`, malformed `issued_at` is `invalid_issued_at`, malformed policy is `invalid_freshness_policy`, malformed clock is `invalid_clock`; non-canonical formats fail `freshness_not_supported` rather than skipping the check | `docs/receipts.md` §"Receipt freshness (`issued_at`) policy" |
| TS enforcement | **Implemented** — `freshness.ts` normalizes the knobs and evaluates the policy; `ReceiptVerifyOptions.maxAgeSeconds` / `futureSkewSeconds` are applied in `verifyCanonical` after signature and kind binding, and survive the strict `ingest` option rewrite | `src/receipts/freshness.ts`, `src/receipts/receipt.ts` |
| Rust enforcement | **Implemented** — `ReceiptFreshnessPolicy` (microseconds, checked construction), `receipt_freshness_error`, `verify_canonical_receipt_with_policy` and `_with_clock_and_policy`; the existing verifier functions never apply a policy | `crates/dirgha-core/src/receipt.rs`, re-exported from `crates/dirgha-core/src/lib.rs` |
| Shared freshness corpus | **Implemented** — 9 signed receipts and 20 cases (fresh, stale, exact boundary, future with/without skew, malformed `issued_at`, policy off, offset/fractional stamps, alternative clocks, invalid policy and clock), signed with a test-only seed | `src/receipts/vectors/receipt-freshness-v1.json` |
| TS corpus test | **Implemented** — every case through `verifyReceipt` and `verifyForIngest`, the off-by-default proof, non-canonical rejection, policy normalization and microsecond boundaries, plus deterministic regeneration (`GEN_RECEIPT_FRESHNESS_VECTORS=1`) | `src/receipts/__tests__/freshness-vectors.test.ts` |
| Rust corpus test | **Implemented** — the same file and verdicts, policy construction/overflow, and the unchanged no-policy path | `crates/dirgha-core/tests/receipt_freshness_vectors.rs` |
| CLI exposure | **Implemented** — `dirgha receipt verify --now <rfc3339> --max-age <seconds> [--future-skew <seconds>]`; `--future-skew` without `--max-age` is a usage error | `src/cli/subcommands/receipt.ts` |
| Ledger/checkpoint freshness, per-receipt clock disambiguation | **Remains out of scope** — the CLI policy applies to a single canonical receipt; passing a max age with a ledger or legacy bundle fails closed as `freshness_not_supported` rather than pretending each record was checked | `src/receipts/chain.ts`, `src/receipts/receipt.ts` |


### Rank 3 seventh slice: canonical receipt chain and Merkle checkpoints (22 December 2026)

The seventh slice closes the chain half of the gap the earlier slices named. Rust
now verifies the canonical hash chain, computes and verifies RFC 6962 Merkle
roots/checkpoints, links checkpoint epochs and detects truncation, reordering
and replay-by-duplication, all against a corpus the TS suite also consumes.
The TS implementation stays canonical; Rust matches its tree shape exactly,
including the fact that it does **not** duplicate an odd trailing leaf.

| Piece | Status | Where |
|---|---|---|
| Chain entry hashing | **Implemented** — `entry_hash = sha256(JCS({schema, seq, prev_hash, receipt}))`, `prev_hash: null` at seq 0, canonical entry bytes are the Merkle leaf preimage | `crates/dirgha-core/src/chain.rs`, re-exported as `chain_entry_hash` / `create_chain_entry` / `create_receipt_chain` / `entry_leaf_bytes` |
| Chain verification | **Implemented** — sequence continuity, `prev_hash`, `entry_hash`, canonical-receipt detection and every embedded receipt signature; byte-identical error strings (`entry[1]: prev_hash mismatch`, ...) | `verify_chain` / `verify_chain_at` / `verify_chain_with_clock` in `crates/dirgha-core/src/chain.rs` |
| RFC 6962 Merkle tree | **Implemented** — `SHA256(0x00 \|\| leaf)` leaves, `SHA256(0x01 \|\| left \|\| right)` nodes, `SHA256("")` empty root, split at the largest power of two below `n`; no odd-leaf duplication | `crates/dirgha-core/src/merkle.rs`, re-exported as `MerkleTree` / `merkle_root` / `leaf_hash` / `node_hash` / `empty_root` |
| Inclusion and consistency proofs | **Implemented** — build/verify the same bundles; malformed input returns `false`, never panics | `crates/dirgha-core/src/chain.rs` (`build_inclusion_proof`, `verify_inclusion_proof_bundle`, `build_consistency_proof`, `verify_consistency_proof_bundle`) and `crates/dirgha-core/src/merkle.rs` |
| Checkpoint creation and signing | **Implemented** — `dirgha.receipt-checkpoint/v1`, Ed25519 over `JCS(checkpoint without signature)`, `previous_checkpoint_sha256` link, optional signed anchor; strict field set and shape checks | `create_checkpoint` / `sign_checkpoint` / `checkpoint_digest` in `crates/dirgha-core/src/chain.rs` |
| Checkpoint verification and epoch chain | **Implemented** — TS reason names (`malformed_checkpoint`, `unsupported_schema`, `unsupported_algorithm`, `signature_invalid`, `key_id_mismatch`, `unknown_key_id`, `key_revoked`, ...), increasing epochs and non-shrinking tree sizes | `verify_checkpoint` / `verify_checkpoint_at` / `verify_checkpoint_chain` in `crates/dirgha-core/src/chain.rs` |
| Ledger verification | **Implemented** — chain + checkpoint root binding, `truncated: checkpoint covers N entries but only M are present`, crash-window tail beyond the checkpoint, optional anchor verifier callback | `verify_ledger` / `verify_ledger_with_anchor` in `crates/dirgha-core/src/chain.rs` |
| Shared chain/Merkle corpus | **Implemented** — 12 chain cases, 10 checkpoint cases, 5 checkpoint-chain cases, 6 ledger cases, roots for 1/2/3/5 leaves plus every inclusion/consistency proof, and the Bitcoin-style odd-leaf counterexample; built with test-only seeds | `src/receipts/vectors/receipt-chain-v1.json` |
| TS corpus test | **Implemented** — same file and verdicts, deterministic regeneration (`GEN_RECEIPT_CHAIN_VECTORS=1`), odd-leaf counterexample and checkpoint root binding | `src/receipts/__tests__/chain-vectors.test.ts` |
| Rust corpus test | **Implemented** — same file, exact verdicts and error strings, roots/proofs, checkpoint links, ledger truncation and entry-leaf byte parity | `crates/dirgha-core/tests/receipt_chain_vectors.rs` |
| Anchor *publishing* hook | **Remains TS-only** — `publishCheckpointAnchor` is an async callback; Rust verifies an optional anchor but does not publish one | `src/receipts/chain.ts` |
| Replay guard and `expected` payload binding | **Implemented in the eighth slice below** | `crates/dirgha-core/src/receipt.rs` |
| Legacy audit/decision chain verification | **Remains TS-only** — different record shapes | `src/receipts/adapters.ts` |


### Rank 3 eighth slice: replay guard and `expected` payload binding (22 December 2026)

The eighth slice closes the last receipt-verification gap the earlier slices
named. TS already had the semantics; Rust now mirrors them for canonical
receipts against one shared stateful corpus. Ordering is part of the contract:
the receipt is fully verified first, then `expected` is bound, then the replay
token is recorded, so a rejected receipt never consumes its nonce.

| Piece | Status | Where |
|---|---|---|
| Replay guard | **Implemented** — `ReceiptReplayGuard` (`new`, `from_tokens`, `has_seen`, `record -> bool`, `len`, `is_empty`); a token is recorded at most once | `crates/dirgha-core/src/receipt.rs`, re-exported as `ReceiptReplayGuard` |
| Replay token | **Implemented** — `canonical_replay_token` returns exactly `nonce:<nonce>` for `dirgha.receipt/v1`; legacy dialects keep their own token shapes in TS | `crates/dirgha-core/src/receipt.rs` |
| `expected` binding | **Implemented** — `payload_matches_expected` mirrors TS `payloadMatches`: every expected key must exist and be JCS-equal, extra payload keys are allowed, and an empty expected object matches anything | `crates/dirgha-core/src/receipt.rs` |
| Named failures | **Implemented** — `ReceiptError::{MalformedExpected, ExpectedMismatch, ReplayDetected}` whose `reason()` is exactly `malformed_expected`, `expected_mismatch`, `replay_detected` | `crates/dirgha-core/src/receipt.rs` |
| Options API | **Implemented (additive)** — `ReceiptVerifyOptions { clock_micros, freshness, expected, replay_guard }` plus `verify_canonical_receipt_with_options`; the existing `verify_canonical_receipt*` functions are unchanged | `crates/dirgha-core/src/receipt.rs` |
| Shared corpus | **Implemented** — 12 stateful cases over 3 signed receipts: exact and nested JCS matches, empty expected, mismatch, missing key, non-object expected, replay first/second, a shared guard across different nonces, failed signature/expected/malformed steps not consuming tokens, and expected-before-replay ordering | `src/receipts/vectors/receipt-replay-expected-v1.json` |
| TS corpus test | **Implemented** — same file and verdicts through `verifyReceipt`, guard unit checks, deterministic regeneration (`GEN_RECEIPT_REPLAY_EXPECTED_VECTORS=1`) | `src/receipts/__tests__/replay-expected-vectors.test.ts` |
| Rust corpus test | **Implemented** — same file and verdicts through `verify_canonical_receipt_with_options`, token/guard checks and a direct failed-step-does-not-consume proof | `crates/dirgha-core/tests/receipt_replay_expected.rs` |
| Legacy dialects | **Implemented in the ninth slice below** — `labs`, `contextdesk` and `core` verify in Rust too; their legacy replay token shapes remain TS-only | `crates/dirgha-core/src/receipt_legacy.rs`, `src/receipts/receipt.ts` |
| Replay persistence | **Out of scope** — the guard is in-memory in both engines; durable replay storage is a caller concern | `src/receipts/receipt.ts`, `crates/dirgha-core/src/receipt.rs` |


### Rank 3 ninth slice: legacy receipt dialects (`labs`, `contextdesk`, `core`) (22 December 2026)

The ninth slice closes the last receipt *offline-verification* gap named in
earlier slices. `verifyReceipt` in TS has always accepted three pre-canonical
dialects alongside `dirgha.receipt/v1`; `dirgha-core` now verifies them too,
with the same verdict shape and the same named reasons, so artifacts written
before the canonical envelope stay verifiable without Node.

| Piece | Status | Where |
|---|---|---|
| Format detection | **Implemented** — `detectFormat`'s structural rules, including the ambiguous `labs`+`core` and `schema`+legacy-field overlaps that must stay `unknown` | `detect_format` in `crates/dirgha-core/src/receipt_legacy.rs` |
| `labs` / `contextdesk` | **Implemented** — embedded-key Ed25519 over `JCS(payload)`, labs `payload_sha256` binding over every field except the reserved `payload_sha256`/`algorithm` pair, and the shared `labs_verification_failed` / `contextdesk_verification_failed` reasons | `verify_labs_like` in `crates/dirgha-core/src/receipt_legacy.rs` |
| Embedded-key trust | **Implemented** — never trusts the embedded key by default: resolver by public key, pinned key, or explicit `trust_embedded_key`; otherwise `trust_store_required`; revoked/clock/key-id failures keep their names | `resolve_embedded_key_trust` in `crates/dirgha-core/src/receipt_legacy.rs` |
| `core` Ed25519 | **Implemented** — hex signature over the UTF-8 `head_hash`, resolver-by-id, resolver-list passes (active, then revoked, then not-yet-valid/invalid-timestamp), and pinned-key fallback with `core_public_key_missing` | `verify_core_ed25519` in `crates/dirgha-core/src/receipt_legacy.rs` |
| `core` HMAC / unsigned | **Implemented** — dependency-free HMAC-SHA256 (`hex` + `sha2`) with length-checked constant-time comparison, and `unsigned-dev` accepted only with `allow_unsigned` as `chain-only` / `legacy-unchecked` | `verify_core_hmac` / `verify_core_unsigned` in `crates/dirgha-core/src/receipt_legacy.rs` |
| Strict `ingest` profile | **Implemented** — `hmac_not_allowed`, `chain_only_not_allowed`, `unsupported_scheme`, and `trust_store_required` before any dialect verification | `verify_legacy_receipt` in `crates/dirgha-core/src/receipt_legacy.rs` |
| Shared legacy corpus | **Implemented** — 51 cases: every dialect and failure reason, tampered signature/payload/hash binding, malformed shapes, unknown/revoked/future keys, invalid clocks, both profiles, signed with test-only seeds at a frozen clock | `src/receipts/vectors/legacy-dialects-v1.json` |
| Rust corpus test | **Implemented** — parses the same trust store, applies the same options and matches every frozen verdict/reason/format/key id; hostile shapes must fail without panicking | `crates/dirgha-core/tests/receipt_legacy.rs` |
| TS corpus test | **Implemented** — same file and verdicts through `verifyReceipt`, plus deterministic regeneration (`GEN_RECEIPT_LEGACY_VECTORS=1`) | `src/receipts/__tests__/legacy-dialects-vectors.test.ts` |
| Canonical dialect in this module | **Deliberately not duplicated** — canonical receipts still verify through `crate::receipt`; the legacy entry point reports `unsupported_format` rather than pretending a second implementation | `crates/dirgha-core/src/receipt.rs`, `crates/dirgha-core/src/receipt_legacy.rs` |
| Replay guard, `expected` binding | **Implemented in the eighth slice above** — opt-in verification options | `crates/dirgha-core/src/receipt.rs` |

### Rank 4 first slice: S2 dual-control approval-ticket verification (22 December 2026)

The approval queue and its state machines stay in TS/Python. This slice ports only the two
pure `lokahi.s2.v1` ticket verifiers so the same tickets can be checked offline in Rust
with the same signed bytes, check order and refusal vocabulary.

| Piece | Status | Where |
| --- | --- | --- |
| Rust module | **Implemented** — `dirgha-core` approval module with constants `S2_TICKET_VERSION` (`lokahi.s2.v1`) and `TICKET_CLOCK_SKEW_MS` (`5_000`) | `crates/dirgha-core/src/approval.rs`, re-exported from `crates/dirgha-core/src/lib.rs` |
| Action digests | **Implemented** — `compute_action_hash` (TS `computeActionHash`) and `s2_action_hash` (TS `s2ActionHash`) are SHA-256 hex of JCS `{tool, input}`; absent or JSON `null` input binds `{}` | `crates/dirgha-core/src/approval.rs`, `crates/dirgha-core/src/jcs.rs` |
| `verifyS2ApprovalToken` mirror | **Implemented** — `verify_s2_approval_token` takes raw `serde_json::Value` and mirrors the TS check order: ticket/version, `alg` dispatch, trusted-key list, expiry/malformed dates, future skew, action hash (including the explicit `actionHash` override), self-approval, nonce replay, signature format, then signature verification against every trusted PEM whose SPKI fingerprint matches; exact reason strings | `crates/dirgha-core/src/approval.rs`, `src/safety/lokahi-conformance.ts` |
| `verifyVoteTicket` mirror | **Implemented** — `verify_vote_ticket` takes raw ticket JSON and the approver ring, validates the ring before the ticket, mirrors the required-field and date checks, the signed optional `approvalId` extension, registered-key fingerprint check and Node-compatible base64 signature decoding, and carries all 17 `VoteTicketReason` values in an enum | `crates/dirgha-core/src/approval.rs`, `packages/control-plane/src/approvals/ticket.ts` |
| PEM parser and fingerprint | **Implemented (strict)** — standard `-----BEGIN PUBLIC KEY-----` SPKI only, exact 44-byte Ed25519 DER (`302a300506032b6570032100` plus 32 key bytes), fingerprint = SHA-256 hex of the DER; invalid PEM makes a ring invalid or a trusted key unusable, never trusted | `parse_ed25519_spki_der` / `parse_ed25519_spki_pem` / `spki_fingerprint_sha256` in `crates/dirgha-core/src/approval.rs` |
| Clock and replay | **Implemented as caller inputs** — epoch milliseconds plus `verify_s2_approval_token_with_system_time` / `verify_vote_ticket_with_system_time`; a successful S2 check inserts its nonce into the caller's `HashSet<String>`, a refusal inserts nothing. The vote verifier is pure because TS leaves replay to the durable `approval_votes` nonce ledger; `VoteTicketReason::TicketReplayed` names that vocabulary entry only | `crates/dirgha-core/src/approval.rs` |
| Shared corpus | **Implemented** — `dirgha.approval-s2-vectors/v1`: 4 fixed-seed test-only Ed25519 keys, 10 PEM cases, 5 action vectors, 42 S2 cases, 57 vote cases and the 17-string reason vocabulary; every signature is made in TS over JCS bytes | `src/receipts/vectors/approval-s2-vectors-v1.json`, builder `src/receipts/__tests__/support/approval-s2-vectors.ts` |
| TS corpus test | **Implemented** — consumes the frozen file through `verifyS2ApprovalToken` and `verifyVoteTicket`, checks the action hash helpers, PEM fingerprints, nonce insertion on success only and full reason coverage, and asserts deterministic regeneration | `src/receipts/__tests__/approval-s2-vectors.test.ts` |
| Rust corpus test | **Implemented** — consumes the same file through `compute_action_hash`, `s2_action_hash`, `parse_ed25519_spki_pem`, `spki_fingerprint_sha256`, `verify_s2_approval_token` and `verify_vote_ticket`; pins nonce effects, replay on second use, verifier purity and vocabulary coverage | `crates/dirgha-core/tests/approval_parity.rs` |
| Runtime wiring and approval store | **Not mirrored** — no Rust desktop approval queue, JSONL/SQLite store, HTTP routes, durable nonce ledger, ticket minting, CLI or SDK wiring; those remain TS/Python and the Rust verifier is additive | `src/approvals/`, `packages/control-plane/src/approvals/`, `docs/APPROVALS.md` |
| Exactness caveats | **Documented in module docs** — the PEM parser is stricter than Node (rejects surrounding text, extra blank lines and non-Ed25519 key types); timestamp parsing accepts ISO dates/date-times with `Z` or numeric offsets and treats offset-less date-times as UTC instead of host-local time, rather than implementing every non-ISO `Date.parse` fallback; Ed25519 verification uses `verify_strict`; a truthy non-string S2 `signature` returns `s2_signature_format_invalid` where TS would throw a `TypeError` | `crates/dirgha-core/src/approval.rs` |

**Regeneration** (run from the repository root):

```bash
GEN_APPROVAL_S2_VECTORS=1 npx vitest run src/receipts/__tests__/approval-s2-vectors.test.ts --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
```

**Verification commands** (run from the repository root):

```bash
/root/.cargo/bin/cargo test -p dirgha-core --offline
npx vitest run src/receipts --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
node scripts/docs-truth.mjs && node scripts/check-doc-paths.mjs && node scripts/check-public-docs.mjs && node scripts/evidence-index.mjs --check
/root/.cargo/bin/cargo clippy -p dirgha-core --offline --all-targets
```

`dirgha-core` has pre-existing clippy warnings in older modules; `approval.rs` itself is
warning-free under the command above.

## 3. Phase-1 concrete slice: exec environment scrub

### Phase-1 status (21 December 2026)

| Piece | Status | Where |
|---|---|---|
| Shared scrub rules in Rust | **Implemented** — pure delta function taking the env map, optional appdir and path separator | `crates/dirgha-core/src/exec_env.rs`, re-exported from `crates/dirgha-core/src/lib.rs` |
| Fixture-driven core parity tests | **Implemented** — all seven fixture cases, independent of the host OS | `crates/dirgha-core/tests/exec_env_fixture.rs`, plus module unit tests in `crates/dirgha-core/src/exec_env.rs` |
| One-shot JSON CLI | **Implemented** as `dirgha-hostd scrub-env` (not `native-host`, see note below) | `crates/dirgha-hostd/src/main.rs` |
| CLI integration test | **Implemented** — drives the real binary over stdin/stdout, including error exits | `crates/dirgha-hostd/tests/scrub_env.rs` |
| Tauri fixture test | **Implemented** — the Tauri `Command` environment is checked against the same fixture through `dirgha_core::exec_env` | `desktop/src-tauri/src/sidecar.rs` |
| Python fixture test | **Implemented** — local Python twin checked against the same fixture | `app_server/test_env_scrub.py` |
| Python sidecar calls the Rust CLI | **Implemented, Rust by default** — `app_server/env_scrub.py` runs `dirgha-hostd scrub-env` by default. With `DIRGHA_RUST_EXEC_ENV` unset or empty (also `1`/`auto`) it resolves the bundled binary first, then `PATH`, then the repo release build; any other value is a binary path. `DIRGHA_RUST_EXEC_ENV=0` (also `off`/`false`) forces the local Python implementation | `app_server/env_scrub.py` |
| `DIRGHA_RUST_EXEC_ENV` flag and fallback | **Implemented** — missing binary, non-zero exit, unparseable/invalid output and native-vs-Python delta disagreement all fall back to Python with one logged reason (never silent, never a wrong delta); forcing Python with `0`/`off`/`false` applies the Python delta directly and logs nothing | `app_server/env_scrub.py`, `app_server/test_env_scrub.py` |
| Packaging the CLI binary into the sidecar bundle | **Implemented, bundled by default when cargo is present** — `desktop/scripts/build-sidecar.py` builds the release `dirgha-hostd` (or copies `DIRGHA_HOSTD_BIN`) and writes it beside the frozen sidecar executable, `<onedir-root>/dirgha-hostd[.exe]`, which is the path `app_server/env_scrub.py` resolves first. `DIRGHA_BUNDLE_HOSTD` selects the behaviour: `auto` (default: build when cargo exists, otherwise print why and continue), `off` (prints that the bundle has no binary), `1`/`required` (build or fail), plus a prebuilt path via `DIRGHA_HOSTD_BIN` (missing/tiny artifact fails the build). `verify_hostd` reports a spawn failure (for example a prebuilt artifact without an execute bit) as a bundling error with a reason instead of leaking a bare `OSError`. Verified at unit level, by `cargo test --workspace -p dirgha-hostd`, and **offline end-to-end** by `HostdBundleEndToEndTest`: it bundles a prebuilt stand-in artifact through the real `bundle_hostd` (no cargo, no network), asserts the copy at `<onedir-root>/dirgha-hostd[.exe]` and that the `scrub-env` smoke check really executed it, covers the 64 KiB floor and every fail-closed branch (`required`/`auto` without cargo, missing, tiny or non-executable artifact, non-zero exit, invalid JSON, non-empty delta for an empty env), and then proves `app_server/env_scrub.py` resolves the bundled copy ahead of `PATH` in a simulated frozen bundle with the default flag and returns its scrubbed result. **Not yet proven: a packaged-installer end-to-end run** (PyInstaller onedir build + Tauri resource copy + installed launch with the default Rust resolution) | `desktop/scripts/build-sidecar.py`, `desktop/scripts/test_build_sidecar.py`, `app_server/env_scrub.py` |
| Tauri crate depends on `dirgha-core` | **Implemented** — `desktop/src-tauri` takes a path dependency on `crates/dirgha-core` and applies `scrub_launcher_env`'s delta; the local copy of the constants and matching rules is gone | `desktop/src-tauri/Cargo.toml`, `desktop/src-tauri/src/sidecar.rs` |

**Placement note:** the plan below originally named the `native-host` binary for the
one-shot subcommand. The implemented slice puts `scrub-env` in `dirgha-hostd` instead
(`crates/dirgha-hostd/src/main.rs`), which already depends on `dirgha-core`; `native-host`
and the Python/Tauri consumers are still pending wiring to the CLI or module.

### What moves

Move the **launcher environment scrub** rules into a single Rust implementation in the
existing `dirgha-core` crate (`crates/dirgha-core/src/exec_env.rs`, re-exported), and let
the Python sidecar call that implementation through the one-shot `scrub-env` CLI instead
of its local `app_server/env_scrub.py` logic. The module and CLI are implemented, the
Tauri host now depends on the module directly, and the Python sidecar uses the CLI by
default (`DIRGHA_RUST_EXEC_ENV=0` opts out; see the status table above). This is the smallest
hot-path primitive with a ready-made test corpus and a real latent drift bug.

Why this slice and not a larger one:

- `desktop/src-tauri/src/sidecar.rs` used to carry its own copy of the rules, with a
  comment saying it "mirrors `app_server/env_scrub.py`" — the duplicate was acknowledged
  in code. It now applies the delta from `dirgha_core::exec_env` instead.
- All consumers already have fixture tests (`sidecar.rs`, `crates/dirgha-core`,
  `app_server/test_env_scrub.py`), so parity vectors were derived from existing cases
  rather than invented.
- The scrub runs on the startup path (`app_server/server.py` `main()` and `sidecar.rs`
  before spawn) and removes interpreter/AppImage variables before child tools inherit them.
- It is pure and idempotent: no database, no RPC method, no state migration.

**Scope limit:** phase 1 covers launcher/AppImage scrub only. Credential-shaped child env
sanitization (`app_server/_upstream/core/harness/env_sanitize.py`) is a separate, larger
rule set and is explicitly not in phase 1.

### Interface

The Rust module owns the logic and unit tests: `scrub_launcher_env(env, appdir,
path_separator) -> ScrubDelta` in `crates/dirgha-core/src/exec_env.rs`, re-exported from
`crates/dirgha-core/src/lib.rs`. The one-shot CLI subcommand is implemented as
`dirgha-hostd scrub-env` in `crates/dirgha-hostd/src/main.rs` (following the existing
subcommand dispatch there); the plan originally named `native-host` for this subcommand.
The CLI is a pure JSON transform so it is testable from Rust, Python and shell without a
long-lived process.

Contract (`dirgha.exec-env/v1`, implemented):

```text
$ dirgha-hostd scrub-env
stdin (schema is optional; when present it must be dirgha.exec-env/v1):
{
  "schema": "dirgha.exec-env/v1",
  "appdir": "/tmp/.mount_Dirgha123",
  "pathSeparator": ":",
  "env": { "PATH": "...", "PYTHONHOME": "...", "...": "..." }
}
stdout:
{
  "remove": ["PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP", "GTK_PATH"],
  "set": { "PATH": "/usr/bin:/bin", "LD_LIBRARY_PATH": "/usr/lib/x86_64-linux-gnu" }
}
```

`appdir` and `pathSeparator` are optional; `pathSeparator` defaults to `:` on POSIX and
`;` on Windows and rejects anything else. The Rust function takes the separator as a
`char` argument, so the same code runs both fixture separators on every OS.

Semantics, matching the current pair with one deliberate fix:

1. Always remove `PYTHONHOME`, `PYTHONPATH`, `PYTHONSTARTUP` when present.
2. For `PATH`, `LD_LIBRARY_PATH`, `XDG_DATA_DIRS`: split on the supplied path separator
   (`:` POSIX, `;` Windows), drop empty entries and AppImage-scoped entries, then:
   remove the variable if nothing remains; set it only when the filtered value differs
   from the input; leave it untouched (not in the delta) when unchanged, preserving the
   existing Tauri "unchanged host values stay inherited" behaviour. An empty input value
   is left untouched.
3. For the eight AppImage-scoped GTK/GLib variables (`GTK_DATA_PREFIX`, `GTK_EXE_PREFIX`,
   `GTK_PATH`, `GTK_IM_MODULE_FILE`, `GDK_PIXBUF_MODULE_FILE`, `GSETTINGS_SCHEMA_DIR`,
   `GI_TYPELIB_PATH`, `GIO_MODULE_DIR`): remove only when non-empty and AppImage-scoped.
4. An entry is AppImage-scoped when it contains `squashfs-root`, contains `/.mount_`,
   equals `appdir` after trimming trailing `/`, or starts with `appdir` followed by `/`.
5. Output `remove` is sorted and `set` keys are sorted (`BTreeMap`); the CLI writes only
   `{remove, set}` to stdout and exits 0. Malformed JSON, missing or non-string `env`, an
   invalid `pathSeparator`, or a wrong `schema` exits 2 with an error JSON object on
   stderr and writes nothing to stdout, so callers apply either a complete delta or none.

**Deliberate parity fix:** the old Python `_in_appimage` used
`os.path.abspath(value).startswith(os.path.abspath(appdir))` without a separator boundary,
while Rust checks exact equality or `appdir` + `/`. For `appdir=/tmp/app.AppDir` and a
sibling `/tmp/app.AppDir2/bin`, Python treated the sibling as bundled and Rust keeps it.
Both the Rust module and `app_server/env_scrub.py` now use boundary-exact appdir matching;
the fixture case `appdir_boundary_sibling` pins it. The Python relative-path resolution
difference remains documented in the fixture's `knownDivergences` block.

### Consumer wiring

Status: **Tauri side implemented** (direct path dependency on `dirgha-core`);
**Python side done behind `DIRGHA_RUST_EXEC_ENV`** (default off).

- `desktop/src-tauri`: depends on `dirgha-core` by path (the crate keeps its own
  `[workspace]`; the dependency resolves as a member of the repository root workspace)
  and applies `dirgha_core::exec_env::scrub_launcher_env`'s `remove`/`set` delta to the
  sidecar `Command`. The parity test still runs the shared fixture against the applied
  `Command` environment, skipping only the separator case the host cannot execute
  (Windows `;` on POSIX and vice versa). The test seam keeps a lookup closure so tests
  never mutate the process environment.

- `app_server/env_scrub.py`: reads `DIRGHA_RUST_EXEC_ENV`. Unset or empty (also
  `1`/`auto`) resolves the `dirgha-hostd` binary from the frozen sidecar bundle first
  (the onedir root beside the sidecar executable, where the sidecar build copies it),
  then `PATH`, then the repo release build; any other value is a path to the binary;
  `0`/`off`/`false` forces the local Python implementation.
  It runs `scrub-env` once per launch with the current environment and applies the
  returned `remove`/`set` delta only when it equals the local Python delta. On a
  missing binary, non-zero exit, invalid output or a parity disagreement it runs the
  existing local function and emits a single diagnostic line plus a returned
  `ScrubOutcome` carrying the reason. The frozen sidecar carries the binary by
  default: `desktop/scripts/build-sidecar.py` copies the release artifact to the onedir
  root (`<bundle>/dirgha-hostd[.exe]`) when `DIRGHA_BUNDLE_HOSTD` is `auto` (default;
  builds when cargo exists, otherwise prints why and continues) or `required`, and
  resolution prefers that bundled copy over `PATH`. A `DIRGHA_BUNDLE_HOSTD=off` build
  ships no binary; that case is printed by the build and logged once at runtime when
  the scrub falls back. The build-side write and the runtime-side read are proven
  together offline by `HostdBundleEndToEndTest` in
  `desktop/scripts/test_build_sidecar.py` (including with the default flag unset); a
  real packaged-installer run is still unproven.
- `desktop/src-tauri/src/sidecar.rs`: keeps its existing Rust implementation for phase 1
  (it is already Rust and runs before spawn) and already has the fixture-driven test so
  the Tauri path is proven equal to the new crate. The Tauri crate is its own workspace
  (`desktop/src-tauri/Cargo.toml` has `[workspace]`), so making it depend on `dirgha-core`
  directly is deferred to avoid pulling the crate graph into the desktop build in phase 1.

### Parity tests

Shared fixture consumed by all implementations (implemented):

```text
fixtures/exec-env/launcher-scrub-v1.json        # schema, cases, expected {remove,set}
crates/dirgha-core/src/exec_env.rs              # module unit tests, including all 7 fixture cases
crates/dirgha-core/tests/exec_env_fixture.rs    # fixture shape + dirgha_core delta parity
crates/dirgha-hostd/tests/scrub_env.rs          # real scrub-env binary parity + error contract
desktop/src-tauri/src/sidecar.rs tests          # reads fixture (platform-separator cases)
app_server/test_env_scrub.py                    # reads same fixture
```

`app_server/test_env_scrub.py` runs the full seven-case corpus against the Python delta
with an explicit separator (so the Windows case also runs on POSIX), and when a
`dirgha-hostd` binary is available it drives the same corpus through both implementations
and asserts identical deltas. The `DIRGHA_RUST_EXEC_ENV` tests cover the default Rust
path, the explicit `0`/`off`/`false` opt-out, missing binary, non-zero exit,
unparseable/malformed output and native-vs-Python disagreement, each asserting an
honest fallback reason.

Cases derived from the existing tests in `sidecar.rs` and `app_server/test_env_scrub.py`:

- bundled AppImage entries stripped from `PATH`/`LD_LIBRARY_PATH`/`XDG_DATA_DIRS`, host
  entries kept, unchanged values omitted from `set`;
- path-list variables removed when every entry is bundled;
- no AppImage: path-list variables untouched, but interpreter variables still removed;
- `appdir` boundary: `/tmp/app.AppDir` matched, `/tmp/app-other` and `/tmp/app.AppDir2`
  kept (the divergence case above);
- empty values ignored; `pathSeparator` respected for POSIX and Windows cases;
- invalid schema/malformed input rejected without output.

### CI rust job

The Rust job already exists in `.github/workflows/ci-heavy.yml` (`rust`, matrix
Ubuntu/Windows/macOS) and runs `cargo test --workspace` plus
`cargo build --release -p native-host`. The implemented tests are picked up by that
workspace run; the targeted commands are `cargo test -p dirgha-core` (module unit tests
plus `crates/dirgha-core/tests/exec_env_fixture.rs`) and `cargo test -p dirgha-hostd`
(including `crates/dirgha-hostd/tests/scrub_env.rs`). No workflow file was changed in
this slice; add a named step (`cargo test -p dirgha-core exec_env`) only if failure
legibility is needed.

- The Python fixture parity already runs in the existing `app-server-python` job, which
  runs `python -m unittest app_server.test_env_scrub app_server.test_sandbox_probe -v`.
- **Implemented at unit level:** `desktop/scripts/test_build_sidecar.py` proves the
  bundled path is `<onedir-root>/dirgha-hostd[.exe]` (the path `env_scrub` resolves),
  that the default mode is `auto`, that `off` bundles nothing, that `auto` skips with a
  printed reason when cargo is absent, that `required`/`DIRGHA_HOSTD_BIN` fail closed on
  a missing or truncated artifact, and that a copied binary is checked with `scrub-env`
  first. `app_server/test_env_scrub.py` proves bundle-before-PATH resolution by default,
  PATH fallback, one logged reason when nothing is found, and that `0`/`off`/`false`
  keep the Python implementation. **Remains:** an end-to-end run of a packaged
  installer with the default Rust resolution; no such artifact was built in this
  slice.
- `cargo build --release -p dirgha-hostd` is added to the existing `rust` CI job so the
  release profile of the bundled binary is compiled on all three platforms.

No new workflow is required for the Rust gate.

### Risks and mitigations

| Risk | Concrete exposure here | Mitigation |
|---|---|---|
| **Two implementations / contract drift** | Three copies exist during phase 1 (new `dirgha-core` module, existing `sidecar.rs`, Python fallback); consumers are not switched yet. The prefix-boundary divergence is fixed in Rust and Python and pinned by the fixture. | One shared fixture, schema tag `dirgha.exec-env/v1`, fail-closed on malformed input, fixture keeps the known divergence cases. Delete the Python rule logic only after one release with no fallback. |
| **RPC parity** | No `dirgha.rpc` method is added or changed; the CLI subcommand is outside the 128-method contract. | Keep `protocol/app-server.schema.json` untouched; run the existing `protocol:check` and contract-inventory tests unchanged. If a later phase exposes this over `dirgha.rpc`, update schema, generated types and `desktop/src/rpc/contract-inventory.test.ts` together. |
| **Packaging** | The frozen sidecar is Python plus a Rust `dirgha-hostd` copied into the onedir root (`DIRGHA_BUNDLE_HOSTD` default `auto`, so a cargo-equipped release build ships the binary while a cargo-less build prints why and falls back to the Python scrub). The sidecar runs without a system Rust toolchain. | Bundling is loud (`DIRGHA_BUNDLE_HOSTD=auto/off/required`, `DIRGHA_HOSTD_BIN` for a prebuilt artifact; missing/truncated artifacts fail closed). Resolution prefers the bundled copy, then `PATH`, then the repo build, and the Python fallback keeps today's behaviour when it is absent or fails; `off` skips bundling explicitly. Unit tests pin placement, resolution order and the honest reasons; a packaged-installer end-to-end run remains unproven. |
| **Memory expectation** | Scrub is a startup-only, small allocation path; it will not visibly move the 86–112 MB sidecar figure. | State the win honestly: this phase removes a duplicate rule set and proves parity/flag/packaging. Memory movement is judged only when policy/provider/session paths move, against the perf README's measured baseline. |
| **Cross-workspace build coupling** | `desktop/src-tauri` is a separate Cargo workspace; adding `dirgha-core` as a path dependency changes its build graph. | Phase 1 does not add that dependency; Tauri keeps its tested local implementation and is checked against the same fixture. |

### Rollback and flag plan

- Flag (`DIRGHA_RUST_EXEC_ENV`), read once at sidecar startup in
  `app_server/env_scrub.py`. Unset or empty (also `1`/`auto`) resolves the bundled
  `dirgha-hostd`, then `PATH`, then the repo release build and calls
  `dirgha-hostd scrub-env`; any other value is an explicit binary path;
  `0`/`off`/`false` forces the local Python implementation. Any failure of the Rust
  path falls back to Python with one diagnostic line, never a wrong delta.
- Rollout: the Rust module, `scrub-env` CLI, fixture tests, Python consumer and
  packaging have landed. The defaults are now Rust for the scrub and `auto` for
  `DIRGHA_BUNDLE_HOSTD` (build when cargo exists, otherwise print why and continue).
  A packaged-installer end-to-end run with the default path remains to be proven. Keep
  the Python fallback for at least one release with no fallback diagnostics before
  removing the Python rule logic.
- Rollback: set `DIRGHA_RUST_EXEC_ENV=0` (or build with `DIRGHA_BUNDLE_HOSTD=off`); no
  code revert, no data migration. The operation is idempotent and mutates only the
  sidecar process environment before serving; both paths produce identical deltas on
  the fixture corpus. There is no RPC, database or receipt change to unwind.

## 4. Non-goals

- **UI stays React + Tauri.** No rewrite of `desktop/src/`, Tauri commands, design tokens
  or RPC transport in this plan.
- **No full sidecar replacement.** The Python upstream runtime, agent loop, tools,
  providers, OAuth, MCP, terminal, git services, skills and plugins stay where they are.
  Phase 1 moves one startup scrub rule set.
- **No new RPC methods or protocol version change.** `dirgha.rpc` 1.0,
  `protocol/app-server.schema.json` and generated types are unchanged in phase 1.
- **No Rust sandbox backend.** bwrap/Seatbelt/Landlock/Windows confinement, seccomp,
  cgroups and microVM tiers are not in phase 1; `dirgha-hostd` keeps its honest
  `CONTAINMENT_NONE` declaration.
- **No policy, approval or receipt semantic change.** The `lokahi-gate` rules, TS/Python
  approval state machines and `dirgha.receipt/v1` / `dirgha.host.receipt/v1` schemas are
  untouched.
- **No storage migration.** SQLite single-writer state and JSONL session files stay in
  Python; no HA/Postgres path is introduced.
- **No CLI/TUI TS kernel migration.** `src/kernel/` and `src/providers/` remain the
  CLI/TUI runtime for now.
- **No memory-target claim.** Idle ≤250 MB / active ≤350 MB remains a target from the
  perf evidence, not a phase-1 outcome.

## 5. Phase-2+ ordering (gates, not commitments)

Only after phase 1's fixture/flag/packaging seam is green:

1. **Policy decision** — the input/decision contract is defined
   ([POLICY-DECISION-CONTRACT.md](POLICY-DECISION-CONTRACT.md)) and
   `lokahi-gate` runs advisory-only behind `DIRGHA_RUST_POLICY_DECISION` with
   a frozen 72-case parity corpus (`fixtures/policy-decision/parity-v1.json`)
   and evidence in
   `docs/validation/evidence/policy-decision-parity-python.json` and
   `docs/validation/evidence/policy-decision-parity-rust.json`. Remaining:
   close the Python-only boundaries the corpus names, expand the corpus, and
   only then let `lokahi-gate` deny.
2. **Receipt verification parity** — canonical `dirgha.receipt/v1` verification,
   RFC 8785 canonicalization, kind/payload marker binding,
   `dirgha.trust-store/v1` document parsing and resolver policy, key clock and
   opt-in receipt freshness, replay guard/`expected` binding, chain/Merkle
   checkpoints, legacy dialects and the two pure `lokahi.s2.v1` ticket verifiers
   are now in `dirgha-core`, against shared frozen corpora
   (`src/receipts/vectors/receipts-v1.json`,
   `src/receipts/vectors/receipt-kind-binding-v1.json`,
   `src/receipts/vectors/receipt-trust-v1.json`,
   `src/receipts/vectors/receipt-trust-clock-v1.json`,
   `src/receipts/vectors/receipt-freshness-v1.json`,
   `src/receipts/vectors/receipt-chain-v1.json`,
   `src/receipts/vectors/receipt-replay-expected-v1.json`,
   `src/receipts/vectors/legacy-dialects-v1.json`,
   `src/receipts/vectors/approval-s2-vectors-v1.json` and
   `fixtures/receipts/jcs-parity-v1.json`). Remaining: rotation scheduling and
   revocation propagation, a unified receipt schema with the Rust host format,
   and runtime wiring so Rust becomes the verifier on live paths rather than an
   offline parity implementation.
3. **Approvals and session store** — the two pure `lokahi.s2.v1` ticket verifiers now
   have Rust parity against `src/receipts/vectors/approval-s2-vectors-v1.json`, but
   unify the approval model and persistence contract first; do not start a Rust store
   while Python and TS state machines disagree on statuses or formats.
4. **Provider streaming** — requires a Rust SSE adapter and a provider compatibility
   corpus; `llm-router` is non-streaming today.
