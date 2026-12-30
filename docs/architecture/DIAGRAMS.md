# Architecture diagram pack

<!-- evidence: desktop/src/rpc/contract-inventory.test.ts -->

**Wave S1b, 21 Dec 2026.** Every path and symbol below was verified to exist in this
worktree by scoped reads/greps (see the verification log at the end). This pack is
deliberately small: one diagram per topic, ≤ ~25 nodes each, captions of one or two
lines. It does **not** duplicate the single end-to-end egress diagram in
[`docs/security/DATA-FLOW.md`](../security/DATA-FLOW.md) — that diagram remains the
source of truth for what leaves the host; this pack is structural only.

---

## 1. System context

*Who talks to what, at the boundary level. Roles are the control-plane roles
(`owner > admin > approver > viewer`, `docs/ARCHITECTURE.md` §The protocol seam).*

```mermaid
flowchart LR
    subgraph USERS["People"]
        OP["Operator / owner"]
        AP["Approver"]
        AU["Auditor / viewer"]
    end

    subgraph SURFACES["Surfaces"]
        CLI["CLI / TUI<br/>src/cli/ · src/tui/"]
        DESK["Desktop<br/>desktop/"]
        WEB["Web console<br/>packages/control-plane"]
        MOB["Mobile<br/>mobile/"]
        MCPX["MCP clients / IDE<br/>src/mcp/ · crates/native-host"]
    end

    subgraph RUNTIME["Runtime + control plane"]
        RT["Runtime (sessions, turns, tools)<br/>app_server/ · src/kernel/"]
        GOV["Governance<br/>approvals · receipts · lokahi-gate"]
    end

    subgraph EXT["External (operator-configured)"]
        PROV["Model providers<br/>src/providers/"]
        IDP["Identity provider / IdP"]
    end

    EV[("Evidence + receipt store<br/>src/receipts/ · src/evidence/")]

    OP --> CLI & DESK & WEB
    AP --> WEB & MOB
    AU --> WEB
    MCPX --> RT
    CLI & DESK & MOB -->|"dirgha.rpc v1.0"| RT
    WEB -->|"HTTP /api/v1 · WS /api/rpc"| RT
    RT --> GOV
    GOV --> EV
    RT -->|"BYOK prompts"| PROV
    WEB <-->|"login claims"| IDP
```

*One RPC contract for every surface; governance sits between the runtime and the
tamper-evident evidence store.* Sources: `docs/architecture/STACK-TAXONOMY.md`,
`docs/ARCHITECTURE.md`, `docs/security/DATA-FLOW.md` (egress detail, not duplicated here).

---

## 2. The five planes (container view)

*Planes and contents verbatim from `docs/architecture/STACK-TAXONOMY.md` §1;
every box is a real directory in this worktree.*

```mermaid
flowchart TB
    subgraph P5["P5 Distribution"]
        NPM["npm @dirgha/code<br/>package.json · bin/"]
        REL["Desktop installers<br/>desktop/release-manifest.json"]
        DEP["Deploy charts<br/>deploy/ · docs/deploy/"]
        EXT2["Extensions<br/>extensions/firefox-mv3/"]
    end

    subgraph P4["P4 Value modules"]
        SAV["Savvy<br/>src/savvy/ · app_server/savvy.py"]
        LAB["Science / lab<br/>packages/science-kit/ · packages/lab-*"]
        BILL["Billing<br/>packages/control-plane/src/billing/"]
    end

    subgraph P3["P3 Governance"]
        GATE["crates/lokahi-gate/ · src/security/"]
        APPR["Approvals<br/>src/approvals/"]
        REC["Receipts<br/>src/receipts/"]
        EVID["Evidence<br/>src/evidence/"]
    end

    subgraph P2["P2 Runtime"]
        AS["app_server/<br/>kernel.py · server.py · store.py<br/>checkpoints.py · workflow.py"]
        CPP["control-plane packages<br/>packages/control-plane/src/<br/>runner · automations · avatars"]
        PROV["Providers · skills · tools<br/>src/providers/ · src/skills/ · src/tools/"]
        SUB["Subagents · kernel loops<br/>src/subagents/ · src/kernel/"]
    end

    subgraph P1["P1 Kernel"]
        CR["crates/<br/>native-host · dirgha-core · llm-router<br/>dirgha-relay · memory-mgp · lokahi-gate"]
        KER["TS agent kernel<br/>src/kernel/agent-loop.ts · goal-loop.ts"]
        SIDE["Tauri sidecar boot<br/>desktop/src-tauri/src/sidecar.rs"]
    end

    P5 -->|"installs / ships"| P1
    P4 -->|"opt-in on top of"| P2
    P2 -->|"policy + proof"| P3
    SIDE -->|"boots"| AS
    CR --> KER
```

*Value modules are opt-in on top of Kernel+Runtime+Governance; Distribution packages
the lower planes.* Source: `docs/architecture/STACK-TAXONOMY.md`.

---

## 3. Surface → transport / RPC seam

*Every surface crosses one seam: the `dirgha.rpc` v1.0 subprotocol over WebSocket or
stdio, or the control-plane HTTP contract. Wire symbols verified by grep.*

```mermaid
flowchart LR
    CLI["CLI / TUI<br/>src/cli/ · src/tui/"]
    DESK["Desktop UI<br/>desktop/src/rpc/"]
    TAURI["Tauri shell<br/>desktop/src-tauri/src/sidecar.rs"]
    BROWSER["Browser console client<br/>desktop/src/rpc/browserRuntime.ts"]
    MOB["Mobile (outbox/queue today)<br/>mobile/src/outbox/"]
    MCP["MCP clients<br/>src/mcp/server.ts · tool-bridge.ts"]
    NH["native-host daemon<br/>crates/native-host/ (stdio JSON-RPC 2.0)"]
    CPW["Web console<br/>packages/control-plane/src/chat/"]

    SCHEMA["Wire contract<br/>protocol/app-server.schema.json<br/>128 methods · 25 notifications"]

    subgraph TRANSPORTS
        WS["WebSocket subprotocol<br/>dirgha.rpc (legacy deepcode.rpc)"]
        STDIOR["stdio JSON-RPC"]
        HTTP["HTTP /api/v1 · WS /api/rpc · SSE"]
    end

    AS["Python runtime<br/>app_server/server.py"]
    CP["Control plane server<br/>packages/control-plane/"]

    DESK --> WS
    BROWSER --> WS
    TAURI --> STDIOR
    CLI & MOB --> STDIOR
    MCP -->|"stdio or http<br/>~/.dirgha/mcp.json"| NH
    MCP -->|"tool bridge"| AS
    CPW --> HTTP
    STDIOR --> AS
    WS --> AS
    HTTP --> CP
    SCHEMA -.->|"generated types, byte-checked<br/>npm run protocol:check"| DESK & BROWSER & TAURI
```

*`sidecar.rs` pins `PROTOCOL_VERSION = "1.0"`; `browserRuntime.ts` negotiates the
`dirgha.rpc` subprotocol (legacy `deepcode.rpc` accepted).* Sources:
`protocol/app-server.schema.json`, `desktop/src-tauri/src/sidecar.rs`,
`desktop/src/rpc/browserRuntime.ts`, `desktop/src/rpc/contract-inventory.test.ts`,
`src/mcp/mcp-config.ts`, `src/cli/subcommands/desktop.ts`.

---

## 4a. Canonical lifecycle state machine

*One lifecycle across all surfaces; object → RPC method mapping is
`docs/architecture/STACK-TAXONOMY.md` §3.*

```mermaid
stateDiagram-v2
    [*] --> Project : project/add
    Project --> Thread : thread/start
    Thread --> Turn : turn/start
    Turn --> ToolCall : notification (25 defined)
    ToolCall --> Approval : approval/request<br/>(preset policy requires it)
    ToolCall --> Artifact : tool output
    Approval --> Artifact : approved → action proceeds
    Artifact --> Receipt : decision recorded<br/>dirgha.receipt/v1
    Thread --> Receipt : session end
    Receipt --> [*]
```

*Objects: Project, Thread, Turn, Tool call, Approval, Artifact, Receipt —
domains in `app_server/store.py`, `app_server/checkpoints.py`,
`src/approvals/`, `src/receipts/`.* Sources: `docs/architecture/STACK-TAXONOMY.md` §3,
`protocol/app-server.schema.json`.

## 4b. Approval state machines (per surface, fail-closed)

*ADR-0002 decision: each surface owns its own vocabulary; unknown states render as
`unknown` with no actions. The brief's `approved_always` does not exist in this tree —
the desktop's second grant is `approved_session` (per-session scope).*

```mermaid
stateDiagram-v2
    state "Desktop<br/>desktop/src/features/execution/approvalState.ts" as D {
        [*] --> dPending : pending
        dPending --> dOnce : approved_once
        dPending --> dSession : approved_session
        dPending --> dDenied : denied
        dPending --> dCancelled : cancelled
        dPending --> dExpired : expired
        dDenied --> [*]
        dExpired --> [*]
    }
    state "Canonical model<br/>src/approvals/model.ts · docs/APPROVALS.md" as C {
        [*] --> cPending
        cPending --> cApproved : decision.outcome=approve<br/>(idempotencyKey, step-up proof)
        cPending --> cDenied : deny (deny wins, terminal)
        cPending --> cExpired : expiresAt passed (HTTP 410)
        cPending --> cCancelled : cancel
        cDenied --> [*]
    }
    state "Control plane<br/>packages/control-plane/src/types.ts" as W {
        [*] --> wPending
        wPending --> wApproved
        wPending --> wRefused : refused (45 s window)
        wPending --> wExpired
        wExpired --> wExpUnowned : expired_unowned
        wRefused --> [*]
    }
    state "CLI S2 contract<br/>src/safety/approval-contract.ts" as S {
        [*] --> sOpen : window open, ttlSeconds ≤ 3600
        sOpen --> sApproved : m of n distinct approvers,<br/>digest of {tool, input} matches
        sOpen --> sRefused : window closed = refusal
        sRefused --> [*]
    }
```

*All four fail closed: only an explicitly `pending`/open row accepts a decision, and
receipt vocabulary (`ALLOW|DENY|INDETERMINATE|ESCALATE`) is kept separate from these
presentation states.* Sources: `docs/adr/0002-approval-state-machines.md`,
`docs/APPROVALS.md`, `desktop/src/features/execution/approvalState.ts`,
`packages/control-plane/src/types.ts`, `src/safety/approval-contract.ts`.

---

## 5. Permission presets state table

*Verbatim tuples from `_PRESET_PROFILES` in
`app_server/_upstream/core/domain/execution_security.py` (lines 215–237):*

| Preset (`accessPreset`) | `permission_mode` | `command_sandbox` | `filesystem_scope` | `approval_policy` |
|---|---|---|---|---|
| **Ask** | `default` | enabled | `workspace` | `on_request` |
| **Read only** | `plan` | enabled | `workspace` | `never` |
| **Full access** | `full_auto` | **disabled** | `unrestricted` | `never` |

The enum values are `ExecutionAccessPreset.{ASK, READ_ONLY, FULL_ACCESS}`;
`ExecutionSecurityProfile.for_preset()` resolves the tuple and `__post_init__` rejects
any profile whose facts disagree with its preset. A legacy `full_auto` mode may still
have sandboxing enabled and is deliberately not relabelled as `full_access` (docstring,
lines 240–248). Per-session override flows through `thread/permission/update` with
`riskAcknowledged` for `full_access` (`docs/architecture/STACK-TAXONOMY.md` §4.2).

---

## 6. Receipt chain + verification

*Format `dirgha.receipt/v1`: RFC 8785 JCS canonicalization, Ed25519 signatures,
hash-chained ledgers, RFC 6962 Merkle checkpoints, offline verification.*

```mermaid
flowchart LR
    ACT["Action / decision"] --> SIG["signReceipt()<br/>src/receipts/receipt.ts<br/>payload_sha256 + Ed25519"]
    SIG --> ENTRY["ChainEntry<br/>src/receipts/chain.ts<br/>createChainEntry(): seq, prev_hash,<br/>entry_hash = sha256(JCS)"]
    ENTRY --> LEDG[("Ledger (JSONL)<br/>verifyChain()")]
    LEDG --> CP["Checkpoint<br/>createSignedCheckpoint()<br/>epoch · tree_size · merkle_root<br/>prev checkpoint sha256"]
    CP --> MT["Merkle tree<br/>src/receipts/merkle.ts<br/>leafHash 0x00 · nodeHash 0x01<br/>inclusion + consistency proofs"]
    CP --> ANCH["AnchorHook<br/>(optional, metadata only)"]

    VER["verifyReceipt()"] --> TS["TrustStore<br/>src/receipts/trust-store.ts<br/>key_id → ReceiptKeyRecord<br/>active | revoked (fail closed)"]
    TS --> RES["state: verified | failed |<br/>legacy-unchecked (never claims success)"]
    LEDG --> VER
    MT --> VEC[("Conformance vectors<br/>src/receipts/vectors/")]
```

*Failures return named reasons (`payload_hash_mismatch`, `signature_invalid`,
`unknown_key_id`, `key_revoked`, `truncated`, …); the trust store never embeds keys in
receipts and revoked keys fail closed.* Sources: `docs/receipts.md`, `src/receipts/`
(`receipt.ts`, `chain.ts`, `merkle.ts`, `trust-store.ts`, `vectors/`).

---

## 6b. Unified security plane (modules as adapters)

*One plane, modules as adapters: one policy decision model, one approval model, one
evidence format, one sandbox capability contract, one verification path
(`SECURITY-ARCHITECTURE.md` §1–§4). Enforcement fails closed in the action path; evidence
is produced alongside and verified offline.*

```mermaid
flowchart TB
    PROP["Action proposal<br/>GuardCall · ActionProposal<br/>inputs masked before trace"]

    subgraph PLANE["Unified security plane"]
        GATE["Guard / Lokahi policy gate<br/>deny-wins rules<br/>+ pinned WASM gate"]
        APPR["Approvals quorum<br/>digest-bound decision<br/>expiry · step-up · m-of-n"]
        SBOX["Sandbox / exec<br/>bwrap · seatbelt · Job Object<br/>capability matrix"]
        RCPT["Receipts<br/>dirgha.receipt/v1<br/>Ed25519 over RFC 8785 JCS"]
        LEDGER[("Receipts ledger<br/>hash chain + Merkle checkpoint<br/>signed epoch checkpoints")]
        VERIFY["Offline verify<br/>TrustStore + public key<br/>no running service"]
        ANCHOR["Anchor hook<br/>Witness / Hetu<br/>anchor reference in checkpoint"]

        subgraph ADAPTERS["Modules as adapters"]
            SCAN["Scan / Arniko<br/>SARIF · VEX · secret hooks"]
            TWIN["TwinSight<br/>honesty verification"]
            PMH["Pay / Mail / Health<br/>spend · machine-mail · sancho"]
        end
    end

    PROP --> GATE
    GATE -->|"deny / fail closed"| RCPT
    GATE -->|"ask"| APPR
    APPR -->|"refused · expired · no quorum"| RCPT
    APPR -->|"approved"| SBOX
    GATE -->|"allow"| SBOX
    SBOX --> RCPT
    RCPT --> LEDGER
    LEDGER --> VERIFY
    LEDGER --> ANCHOR
    ANCHOR -.->|"anchorVerifier"| VERIFY
    SCAN -.->|"findings, planned policy input"| GATE
    TWIN -.->|"honesty evidence, planned"| GATE
    PMH -.->|"documented adapters, planned wiring"| APPR
```

*The request path runs proposal → gate → approval → sandbox → receipt → ledger → offline
verify, with the anchor hook beside verification (the anchor reference is checked by
`verifyLedger`'s optional `anchorVerifier`). Dashed module feeds are documented inputs whose
policy wiring is planned, not shipped.* Sources: `docs/architecture/SECURITY-ARCHITECTURE.md`
§2–§4, `docs/MODULES.md`, `src/safety/guard/`, `src/approvals/`, `src/receipts/`,
`src/safety/sandbox/`.

---

## 7. Deployment shapes

*Grounded in `docs/ARCHITECTURE.md` §Deployment shapes and the `deploy/` tree; the
egress arrows are documented in `docs/security/DATA-FLOW.md` (not re-drawn here).*

```mermaid
flowchart TB
    subgraph LOCAL["Shape 1: local single host (pilot default)"]
        CLI2["CLI / TUI<br/>bin/dirgha.mjs"]
        DESK2["Desktop + sidecar<br/>desktop/ + app_server/"]
        CP2["Control plane<br/>packages/control-plane"]
        DB[("Local state<br/>~/.dirgha + one SQLite file")]
        CLI2 & DESK2 & CP2 --> DB
    end

    subgraph CONTAINER["Shape 2: one container, one writer"]
        IMG["deploy/Dockerfile<br/>distroless Node 22 · uid 65532<br/>read-only root · volume /data"]
        COMP["deploy/compose/docker-compose.yml"]
        AIR["deploy/airgap/ (offline install)"]
    end

    subgraph ORCH["Shape 3: orchestrators"]
        HELM["deploy/helm/dirgha<br/>replicaCount: 1 (default)"]
        CLOUD["deploy/aws · deploy/azure · deploy/gcp<br/>same image digest · maxScale: 1"]
    end

    subgraph FLEET["Shape 4: remote runners / relays"]
        RUN["Runner<br/>packages/control-plane/src/runner/"]
        RELAY["Relay / hostd<br/>crates/dirgha-relay/ · crates/dirgha-hostd/"]
        RUN -.-> RELAY
    end

    CI[("CI: .gitea/workflows/linux-ci.yml<br/>(= .forgejo/workflows/linux-ci.yml)")]

    HELM --> IMG
    CLOUD --> IMG
    CI -->|"builds + signs"| IMG
    CI -->|"publishes"| REL["Releases<br/>desktop/release-manifest.json<br/>docs/RELEASES.md"]
```

*There is no HA claim: one host, one SQLite writer; the Helm chart rejects
`replicaCount > 1` and `database.type: postgres` at render time because no
Postgres driver exists (`docs/ARCHITECTURE.md`, `docs/KNOWN-LIMITS.md`,
`docs/design/store-ha-design.md`).
Sandbox/durability contracts for runners: `docs/architecture/RUNNER-SANDBOX.md`,
`docs/architecture/DURABLE-RUNS.md`.*

---

## Verification log (21 Dec 2026, this worktree)

`Test-Path` over every cited path returned `True` for all 36 path checks in two batches,
including: `docs/architecture/STACK-TAXONOMY.md`, `docs/ARCHITECTURE.md`,
`docs/APPROVALS.md`, `docs/adr/0002-approval-state-machines.md`, `docs/receipts.md`,
`docs/security/DATA-FLOW.md`, `protocol/app-server.schema.json`,
`desktop/src-tauri/src/sidecar.rs`, `desktop/src/rpc/browserRuntime.ts`,
`desktop/src/rpc/contract-inventory.test.ts`, `src/mcp/` (7 files),
`packages/control-plane/src/` (approvals, evidence, billing, runner, avatars, chat,
automations), `src/approvals/` (`model.ts`, `store.ts`, `adapters.ts`, `wait.ts`),
`src/receipts/` (`receipt.ts`, `chain.ts`, `merkle.ts`, `trust-store.ts`, `vectors/`),
`app_server/_upstream/core/domain/execution_security.py`, `crates/` (13 crates listed),
`src/kernel/` (`agent-loop.ts`, `goal-loop.ts`), `deploy/` (Dockerfile, compose, helm,
aws, azure, gcp, airgap), `docs/deploy/`, `.gitea/workflows/linux-ci.yml`,
`.forgejo/workflows/linux-ci.yml`, `desktop/release-manifest.json`, `bin/dirgha.mjs`,
`mobile/capacitor.config.json`, `src/safety/approval-contract.ts`,
`desktop/src/features/execution/approvalState.ts`, `packages/control-plane/src/types.ts`.

Symbol greps that grounded specific claims:

- `_PRESET_PROFILES` tuples (lines 215–237) and `ExecutionAccessPreset` values
  (`ask`, `read_only`, `full_access`) — `execution_security.py`.
- `PROTOCOL_VERSION: &str = "1.0"` — `desktop/src-tauri/src/sidecar.rs:18`.
- `RPC_PROTOCOL = "dirgha.rpc"`, `LEGACY_RPC_PROTOCOL = "deepcode.rpc"` —
  `desktop/src/rpc/browserRuntime.ts:24–25`.
- `ApprovalStatus = "pending" | "approved" | "refused" | "expired" | "expired_unowned"`
  and `CanonicalApprovalStatus` — `packages/control-plane/src/types.ts:106,109`;
  desktop `approved_once | approved_session | denied | cancelled | expired` —
  `approvalState.ts:12,21–31`.
- Receipt exports (`createChainEntry`, `verifyLedger`, `buildInclusionProof`,
  `MerkleTree`, `leafHash`, `ReceiptKeyRecord`, `KeyStatus`) — greps over
  `src/receipts/{chain,merkle,trust-store}.ts`.
- `/api/v1/...` routes and `text/event-stream` SSE — greps over
  `packages/control-plane/src/{acp,agents,approvals}/routes.ts`.

**Deliberate deviation from the brief:** the approval machine is drawn with the real
per-surface states (`approved_session`, not `approved_always`; control-plane
`refused`/`expired_unowned`) because ADR-0002 forbids flattening vocabularies, and no
`approved_always` symbol exists in this worktree.
