# Architecture

<!-- evidence: desktop/src/rpc/contract-inventory.test.ts -->

Dirgha is a local-first execution harness for coding agents and physical-AI
workflows: one governed action path — provider call, tool call, policy verdict,
approval, receipt — reachable from five surfaces that share the same policy
engine, the same evidence ledger and the same tell-the-truth rules. The CLI and
TUI are the primary interface and work with no account and no server; the Tauri
desktop app and the web console are visual clients over the same JSON-RPC shapes;
a self-hostable control plane adds accounts, workspaces, signed policy manifests
and a human approval queue; the lab SDK runs deterministic, offline experiments
that can never actuate hardware. Nothing here is a hosted service you must adopt:
the local path is complete on its own, and every remote surface is optional.

## The five surfaces

| Surface | Entry point | Transport | Auth | Primary users |
|---|---|---|---|---|
| **CLI / TUI** | `bin/dirgha.mjs` → `src/cli/main.ts`; verb list lives in `src/cli/help-text.ts` | Process stdio (text or NDJSON with `--json`); files under `~/.dirgha`; loopback HTTP only for `dirgha web` | Provider keys from the environment or `~/.dirgha/keys.json`; no Dirgha account | Solo developers, CI jobs, headless automation |
| **Desktop** | `desktop/src` (React 19 + Tauri v2), sidecar in `app_server/` | JSON-RPC 2.0 over stdio between the Tauri command layer and the sidecar (`invoke("rpc_request", …)`) | Local process boundary plus the workspace `TrustState`; no account | Engineers reviewing diffs, terminals and approvals in one window |
| **Web console + marketing** | `npm run build:web` bundle served by the control plane's `STATIC_DIR`; a Capacitor shell wraps the hosted PWA; the marketing site is not built from this repository | WebSocket `/api/rpc` for RPC, HTTP for the rest, SSE for live events | `dirgha_session` HttpOnly cookie + `x-dirgha-csrf`, or `Authorization: Bearer drg_live_…`; roles `owner` > `admin` > `approver` > `viewer` | Approvers, workspace admins, auditors; the marketing site only calls `POST /api/v1/leads` |
| **Control plane** | `packages/control-plane/src/server.ts`, `127.0.0.1:4100` | HTTP JSON plus SSE (`/api/v1/events`); ACP (JSON-RPC 2.0 over stdio) to one operator-configured agent | Cookie + CSRF, bearer tokens, GitHub/Google OAuth, generic OIDC SSO | Platform operators, approvers, evidence recipients |
| **Lab SDK** | `packages/lab-sdk` (`dirgha-lab-sdk` bin and TypeScript API) | None — JSON files in, exactly one JSON value out | None; evidence verifies with an HMAC or a public key, and unsigned development evidence must be opted into | Lab and robotics engineers, QC reviewers |

The CLI verb list is a single exported constant, quoted here rather than
paraphrased: `ask "<prompt>"`, `chat "<prompt>"`, `demo [--keep] [--json]`,
`web [--port=<n>] [--json]`, `policy <keygen|init|sign|verify|approve|evidence>`,
`verify "<goal>" --accept "<cmd>"`, `desktop [--port=<n>] [--dev]`. The full set
lives in `src/cli/help-text.ts`; that file is the source of truth and this page
does not restate a count of it.

## Agent execution path

```
composer (desktop/web)  or  CLI prompt
        │
        ▼  RPC  (JSON-RPC over stdio, or WebSocket /api/rpc)
  kernel/agent-loop.ts  ──►  context transform (soul, primer, skills, compaction)
        │
        ▼
  providers/*  ──►  one wire transport (chat-completions, messages, generate, local llama.cpp)
        │
        ▼
  tool_use block
        │
        ▼
  safety/policy.ts  ──►  WASM capability gate + host rules + shipped rules
        │                    ALLOW ─────────────► execute
        │                    REFUSE ────────────► return reason to the model
        │                    ESCALATE ──────────► approval (below)
        ▼
  approval-bus / control-plane approvals  ──►  decision, bound to the action digest
        │
        ▼
  evidence ledger  ──►  hash chain ──►  signed receipt ──►  evidence bundle
```

Three properties are deliberate. The gate runs *before* the tool executes and a
missing gate refuses rather than falls open. An approval is bound to the digest
of the exact `{tool, input}` payload, so a ticket minted for one action cannot be
replayed against another. Every decision lands in the chain before the next turn
starts, so the transcript and the evidence cannot disagree.

## The protocol seam

There are two contracts and one honest caveat.

**Desktop contract.** `desktop/src/generated/app-server.ts` defines the JSON-RPC
2.0 method surface; `desktop/src/rpc/contracts.ts` derives `RpcMethod`,
`MethodParams` and `MethodResults` from it, so a client cannot name a method that
the generator did not emit. Requests, successes, failures (with `code`,
`retryable`, `correlationId`) and notifications are all typed from that one file.

**Control-plane contract.** HTTP JSON under `/api/v1/…`, documented endpoint by
endpoint in `packages/control-plane/README.md`, with the web client's copy of the
types in the `dirgha-web` console's `controlPlaneContract.ts`. Contract deltas are
additive and pasted into that file; no existing request or response shape is
changed in place.

**The caveat.** The desktop schema is committed at
`protocol/app-server.schema.json`, and `desktop/src/generated/app-server.ts` is
generated from it by `desktop/scripts/generate-protocol.mjs`, guarded
byte-for-byte by `npm run protocol:check` in CI. `docs/PROTOCOL.md` records the
measured inventory (2026-12-26): 136 declared methods, 94 called by the
desktop, 106 implemented in the app server, 0 delegated to the upstream
dispatcher and 0 called methods without an implementation. The drift guards are
`protocol:check`, `desktop/src/rpc/contract-inventory.test.ts` and
`app_server/inventory_methods.py --check`.

## Data and evidence

- **Sessions** are append-only JSONL under `~/.dirgha`, with SQLite state for
  indexes, mailbox and agent tasks; `dirgha undo`, `compact` and
  `export-session` operate on that store, never on a live process's memory.
- **Audit log** is append-only, hash-chained JSONL whose entry kinds are
  `tool_call`, `approval`, `policy_decision`, `model_call`, `session_start`,
  `session_end` and `error`; it is read back by `dirgha audit list|tail|search` and
  `dirgha cost`.
- **The canonical record** is a `dirgha.decision-receipt/1` receipt: action id and
  digest, decision (`ALLOW|DENY|INDETERMINATE|ESCALATE`), reason code, policy,
  approvals, obligations, evidence references, issuer fingerprint, per-field
  digests and an Ed25519 signature over the RFC 8785 canonical payload.
- **Evidence bundles** are `dirgha.evidence-bundle/1` exports with a signed
  checkpoint (`count`, `headDigest`, `chainDigest`), so truncation fails
  verification instead of passing silently. A tampered bundle names the field
  that changed. One receipt also exports as a DSSE envelope that verifies
  offline; that is an evidence-envelope slice, not a certified SCITT profile.
- **Parallel surfaces exist and are documented, not merged.** `src/evidence/SURFACES.md`
  states exactly what the gateway ledger, the Rust host receipt and the policy
  trace each emit, and that their verdict vocabularies and key encodings differ.
  They are not interchangeable, and no proof transfers between them.
- **Desktop tool receipts.** The real desktop app-server evaluates every tool
  call through the bundled `dirgha-native-host` gate before the permission
  engine and attaches a canonical `dirgha.decision-receipt/1` record to the
  tool item (`verdict`, `decision`, `receipt`, `receiptHash`, `gate`,
  `approval`). The receipt is unsigned (`signature: null`, `issuer: null`) and
  carries the kernel's signed audit entry in `policy.auditEntry`; the UI shows
  `ALLOW · recorded sha256:…`. A missing kernel, kernel error, missing audit
  entry or invalid audit chain fails closed with `UNMEASURABLE` and no receipt.
  The native e2e stub's `dirgha.native-e2e-receipt/1` remains simulated test
  evidence, not a production receipt.

A valid signature proves integrity and authorship. It does not prove that a
decision was wise, and Dirgha is not the auditor — it produces evidence an
auditor can check offline.

## Deployment shapes

| Shape | What it is | Bound |
|---|---|---|
| Local single host | The default. CLI, TUI, desktop and control plane on one machine, state in `~/.dirgha` and one SQLite file | The only supported shape for the pilot scope |
| Container image | `deploy/Dockerfile`: pinned distroless Node 22, uid `65532`, one writable volume at `/data`, read-only root; `DIRGHA_REQUIRE_DEPLOY_ENV=1` exits `78` naming a missing variable instead of failing on the first request | One container, one writer |
| Helm | `deploy/helm/dirgha`: non-root, read-only root, capabilities dropped, probes on `/api/health`, NetworkPolicy, org policy lock mountable at `/etc/dirgha/policy.json` | One replica on SQLite; `replicaCount > 1`, `database.type: postgres` and `hpa.maxReplicas > 1` are rejected at render time |
| Cloud templates | `deploy/aws`, `deploy/azure`, `deploy/gcp` — the same image digest in all three, secret store and durable volume supplied per platform | One task or one Cloud Run instance (`maxScale: 1`) |

**There is no HA claim.** `docs/KNOWN-LIMITS.md` states it plainly: one host, no
failover claim, no multi-tenant isolation proof beyond local tests. The server's
store is SQLite through `node:sqlite` and the code has no Postgres driver. The
Helm chart runs one replica and rejects `replicaCount > 1`, `database.type:
postgres` and `hpa.maxReplicas > 1` at render time; the enterprise overlay is a
non-HA overlay (OIDC/SCIM secret references, stricter egress, ServiceMonitor,
org policy lock). Multiple writers against one SQLite file is a corruption
path, not a scale-out plan; anything larger needs the Postgres HA design
(`docs/design/store-ha-design.md`, proposed and not implemented).

## Where to change what

| Feature slice | Directory |
|---|---|
| CLI verbs, flags, help text | `src/cli/` (`help-text.ts` is the top-level source of truth) |
| TUI rendering and status bar | `src/tui/` |
| Agent loop, message types, event stream | `src/kernel/` |
| Wire transports and provider classes | `src/providers/` |
| Model catalogue, cost tracking, failover | `src/intelligence/`, `src/auth/` |
| Policy gate, approvals, traces, demo engine | `src/safety/` |
| Tools registry and built-in tools | `src/tools/` |
| MCP client and transports | `src/mcp/` |
| Sessions, memory, compaction, projection | `src/context/`, `src/state/` |
| Audit log writer and reader | `src/audit/` |
| Receipts, bundles, checkpoints, DSSE | `src/evidence/` |
| Skills, extensions, hooks | `src/skills/`, `src/extensions/`, `src/hooks/` |
| Fleet, sub-agents, orchestrator | `src/fleet/`, `src/subagents/`, `src/orchestra/` |
| Gateway, host transport, cluster | `src/gateway/`, `src/connect/`, `src/cluster/` |
| Desktop UI, RPC client, protocol types | `desktop/src/` (`rpc/contracts.ts`, `generated/app-server.ts`) |
| Desktop sidecar (JSON-RPC service) | `app_server/` |
| Control-plane routes, policy signing, approvals | `packages/control-plane/src/` |
| Lab workflows and evidence | `packages/lab-*` |
| Rust kernel, policy gate, host daemon | `crates/` |
| Container, Helm, cloud templates | `deploy/` |
| This document's limits | `docs/KNOWN-LIMITS.md` |

Decision records live in `docs/adr/`: the protocol contract, per-surface approval
state machines, and billing mock isolation. The end-to-end agent and enterprise integrator quickstart is at
[AGENT-INTEGRATION.md](AGENT-INTEGRATION.md).
