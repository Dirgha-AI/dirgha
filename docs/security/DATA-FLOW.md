# Data flow — what leaves the host, what is stored, and when it is deleted

<!-- evidence: scripts/__tests__/release-truth.test.mjs -->

> **Scope.** This page follows the documented surfaces in
> `docs/ARCHITECTURE.md` and the data tables in
> `docs/privacy/DATA-RESIDENCY.md`, `docs/privacy/CLI-TELEMETRY.md`,
> `docs/AGENT-INTEGRATION.md` and `packages/control-plane/README.md`.
> "Leaves the host" means data that crosses the local machine boundary —
> to a model provider, an identity provider, an external integration, or
> (only when opted in) the telemetry endpoint. Local-only stays local.
> Operator-chosen integrations are shown with their enabling variable so
> an operator can see which egress is configured for their deployment.

## 1. Diagram (Mermaid)

```mermaid
flowchart TB
    subgraph HOST["Operator host (local boundary)"]
        direction TB
        CLI["CLI / TUI<br/>bin/dirgha.mjs"]
        DESK["Desktop app + JSON-RPC sidecar<br/>desktop/ + app_server/"]
        CP["Control plane<br/>packages/control-plane (127.0.0.1:4100)"]
        DB[("SQLite + volume<br/>DIRGHA_DB_PATH<br/>workspaces/ + history/")]
        GATE["Pre-execution policy gate<br/>WASM + host/shipped rules"]
        LEDG["Signed evidence ledger<br/>hash-chained JSONL"]
        CLI --> GATE
        DESK --> GATE
        CP --> GATE
        GATE --> LEDG
        CP --> DB
        CLI --> LEDG
        CP --- CP
    end

    subgraph PROVIDER["Model provider (operator-configured)"]
        MPC["Cloud model endpoint<br/>or local model server<br/>(loopback, when configured)"]
    end

    subgraph EXTERNAL["External services (only when configured)"]
        IDP["Identity provider<br/>OIDC / OAuth<br/>(OIDC_*, GITHUB_*, GOOGLE_*)"]
        MAIL["Mail provider<br/>(RESEND_*)"]
        BILL["Billing processors<br/>(STRIPE_*, RAZORPAY_*)"]
        MCP["Allowlisted MCP servers<br/>(DIRGHA_MCP_ALLOWED_SERVERS)"]
        SCIM["SCIM caller (inbound)<br/>(DIRGHA_SCIM_*)"]
        SEARCH["Optional keyless search integration"]
        GW["Dirgha gateway<br/>api.dirgha.ai<br/>(logged-in CLI sessions)<br/>(DIRGHA_GATEWAY_URL)"]
    end

    subgraph OPTIN["Opt-in only"]
        TELE["Telemetry endpoint<br/>https://t.dirgha.ai/v1/cli"]
        UPDC["npm registry<br/>(update check)"]
    end

    CLI -->|"prompts + masked context<br/>(BYOK env key)"| MPC
    DESK -->|"prompts + context<br/>(BYOK env key)"| MPC
    CP -->|"hosted-chat keys<br/>(server-side *_API_KEY, see env contract)"| MPC
    CP <-->|"login claims<br/>(subject, email, groups)"| IDP
    CP -->|"lead / approval mail<br/>(addresses only)"| MAIL
    CP -->|"billing identifiers<br/>(not tenant content)"| BILL
    CP -->|"whatever a tool call sends<br/>(operator-controlled)"| MCP
    SCIM -->|"provisioning requests arrive<br/>(nothing is sent out)"| CP
    CLI -->|"query (when the tool is used)"| SEARCH
    CLI -.->|"audit records per turn<br/>(opt-in per gateway + logged in)"| GW
    CLI -.->|"minimal counters only<br/>(enabled off by default)"| TELE
    CLI -->|"version lookup only<br/>(no identifiers)"| UPDC

    style HOST fill:#f6f8fa,stroke:#333
```

*Reading the diagram.* Solid arrows are configured integrations that
carry data when used. The dashed arrows are opt-in egress that does not
require an integration key: the usage ping (off by default) and the
gateway audit push (off by default; runs only after
`dirgha telemetry enable` opts the current gateway in and while the CLI
is logged in; stopped by `dirgha telemetry disable`, `DIRGHA_TELEMETRY=0`
or `dirgha logout`). One solid arrow is neither telemetry nor a
third-party integration and is easy to miss: the update check (not gated
by the telemetry toggle — it is a version lookup that sends no content,
and can be disabled with `DIRGHA_NO_UPDATE_CHECK=1`).

## 2. Surface-by-surface text flow

### 2.1 CLI / TUI (local-first)

- **Entry.** `bin/dirgha.mjs`, `src/cli/main.ts`; no account, no server.
  Files under `~/.dirgha` (sessions JSONL + SQLite indexes, audit log,
  evidence ledger, `keys.json` mode `0600`, `control-plane.json` after
  login). (`docs/ARCHITECTURE.md`.)
- **Leaves the host.**
  - **Model provider** — the model provider the operator configured
    (cloud endpoint or local server) receives the prompts and masked
    context needed for the turn, authenticated with the BYOK key from
    the environment. A fully offline run against a local model server
    leaves no host. (`docs/AGENT-INTEGRATION.md` §2;
    `packages/control-plane/README.md` "Local model discovery" — probe
    returns identifiers only, nothing proxied.)
  - **Telemetry** (only if `dirgha telemetry enable`, and never when
    `DIRGHA_TELEMETRY=0/false/off`): one POST per event to
    `https://t.dirgha.ai/v1/cli` with exactly `api_key`,
    `event`, `distinct_id` (hash of session id), `properties`
    (version, OS family, Node major, command name / error class) and
    `timestamp`. Never sent: prompts, responses, file contents, keys,
    home-directory paths. (`docs/privacy/CLI-TELEMETRY.md`.)
  - **Audit sync** — off by default. Runs only when telemetry is enabled
    (`dirgha telemetry enable`, not `DIRGHA_TELEMETRY=0/false/off`), the
    current gateway base URL is opted in under
    `telemetry.auditSync.gateways` in `~/.dirgha/config.json`, and the CLI
    holds an unexpired login token. `dirgha telemetry enable` records the
    opt-in for the gateway in effect at that moment (`DIRGHA_GATEWAY_URL`,
    default `https://api.dirgha.ai`); `dirgha telemetry disable` clears
    every gateway opt-in. While all three hold, each agent turn pushes the
    turn's audit records to
    `https://api.dirgha.ai/api/agent-sessions/<session-id>/logs`
    (override the base with `DIRGHA_GATEWAY_URL`) as one POST per entry,
    authenticated with the bearer token from `~/.dirgha/credentials.json`.
    The body is `kind`, `ts`, `payload`, `sessionId`; for a permission
    decision the payload holds the tool name, action, resource (a path or
    URL), decision and rule ids, writable roots, and tool inputs after the
    secret masker has run. This is local audit state leaving the host, and
    the telemetry toggle controls it: `dirgha telemetry disable`,
    `DIRGHA_TELEMETRY=0` or `dirgha logout` stops it.
    (`docs/privacy/CLI-TELEMETRY.md` "Audit sync to the gateway".)
  - **Update check**: ≤ once per 6 hours to the npm registry for the
    latest release version; no content or identifiers; opt out with
    `DIRGHA_NO_UPDATE_CHECK=1`. (`docs/privacy/CLI-TELEMETRY.md`.)
  - **Crash reports** — only via explicit
    `dirgha doctor --send-crash-report` with a preview (CLI version, OS
    bucket, Node major, the last recorded error with home paths redacted,
    the last five audit entries, and environment-variable names only) and
    an abort option. Otherwise nothing leaves. It posts to the configured
    telemetry endpoint and is not gated by the telemetry toggle.
    (`docs/privacy/CLI-TELEMETRY.md`.)
  - **Optional search tool** — if the operator runs the built-in keyless
    search integration, the query is the only payload.
- **Stored locally.** Sessions, audit JSONL, evidence bundles,
  memories, screenshots (`~/.dirgha/screenshots` for the browser tool).
  Masked secret placeholders replace registered secrets before hosted
  requests (limited masker — see Overview §4). (`docs/ARCHITECTURE.md`;
  `docs/safety.md`.)
- **Deletion / retention.** `dirgha undo`, `compact`, `export-session`
  operate on the local store; local retention is the operator's disk
  policy. Telemetry server-side retention: anonymous events 90 days then
  aggregated; crash bundles 30 days. (`docs/ARCHITECTURE.md`;
  `docs/privacy/CLI-TELEMETRY.md`.)

### 2.2 Desktop (Tauri + sidecar)

- **Entry.** React/Tauri UI talking to the Python sidecar over
  JSON-RPC 2.0 on stdio (`invoke("rpc_request", …)`). Contracts derived
  from `desktop/src/generated/app-server.ts`.
  (`docs/ARCHITECTURE.md`; `docs/PROTOCOL.md`.)
- **Leaves the host.** Same model-provider flow as the CLI (same policy
  engine, same ledger). Explicit "Sync to control plane" actions upload
  checkpoints and browser proofs only; there is no automatic/background
  upload — the UI shows honest disconnected/error states otherwise.
  (`CHANGELOG.md` 2.2.10; `docs/ARCHITECTURE.md`.)
- **Stored locally.** Desktop workspace state, workflow artefacts and
  plugin state stay on the machine except through explicitly configured
  providers. (`docs/privacy/PRIVACY_AND_DIAGNOSTICS.md`.)
- **Deletion / retention.** Local store policy; synced records then
  follow the control-plane retention described in §2.4.

### 2.3 Web console (control-plane bundle)

- **Entry.** `dirgha-web` bundle served from `STATIC_DIR` by the
  control plane; WebSocket `/api/rpc` + HTTP + SSE. Auth: `dirgha_session`
  HttpOnly cookie + `x-dirgha-csrf`, or bearer token; roles
  `owner` > `admin` > `approver` > `viewer`. (`docs/ARCHITECTURE.md`.)
- **Leaves the host.** Browser → control plane (same host or operator
  ingress). Beyond that, the console has no direct model-provider egress
  in this tree; model calls go through the control plane (§2.4) or the
  local model probe (identifiers only). The marketing site, built
  separately, only calls `POST /api/v1/leads`.
  (`docs/ARCHITECTURE.md`; `packages/control-plane/README.md`.)

### 2.4 Control plane

- **Stores (all in one residency unit).** Users, sessions, token hashes,
  OIDC grants, memberships; policy manifests + signatures; trace bundles
  + verdicts; scan evidence (SARIF, CycloneDX, OpenVEX, CSAF);
  approvals; run records/comments/shares; billing orders/entitlements;
  workspace file sandbox + per-path history files; workspace Ed25519
  private keys as AES-256-GCM ciphertext. Master key: environment only,
  never stored. `DIRGHA_DB_PATH` picks the directory; SQLite WAL also
  creates `-wal`/`-shm` beside it. (`docs/privacy/DATA-RESIDENCY.md` §1.)
- **Leaves the deployment (configured integrations only).**

| Integration | Data that leaves | Enabling config |
|---|---|---|
| OIDC identity provider | Sign-in subject, email, group claims on login | `OIDC_*` |
| GitHub / Google OAuth | OAuth identity and profile | `GITHUB_*`, `GOOGLE_*` |
| Mail provider | Email addresses for lead/approval notifications | `RESEND_*` |
| Billing processors | Billing identifiers and subscription state (not tenant content) | `STRIPE_*`, `RAZORPAY_*` |
| Contact webhook | Contact-form content | `CONTACT_WEBHOOK_URL` |
| Allowlisted MCP servers | Whatever a tool call sends; operator-controlled | `DIRGHA_MCP_ALLOWED_SERVERS` |
| Hosted chat / model discovery | Prompt context (hosted chat with server keys) or identifiers only (loopback probe) | Server-side `*_API_KEY` hosted-chat keys (see `docs/deploy/env.md`); `OLLAMA_*`, `LLAMA_*`, `VLLM_*` |
| SCIM | Nothing sent out — provisioning requests arrive from the customer IdP | `DIRGHA_SCIM_*` |

  (`docs/privacy/DATA-RESIDENCY.md` §2; `docs/deploy/env.md`.)
- **Model provider.** Chat/demo scratch output goes to OS temp
  directories and is removed after the request. Local model discovery
  probes Ollama / llama-server / vLLM in parallel under a 250 ms
  deadline and returns model identifiers only — nothing is proxied.
  (`docs/privacy/DATA-RESIDENCY.md` §1;
  `packages/control-plane/README.md`.)
- **Loopback chat.** `dirgha web` is a separate read-only localhost
  dashboard over `127.0.0.1` (audit, cost, ledger); it never binds
  `0.0.0.0`. (`docs/AGENT-INTEGRATION.md` §8.)

### 2.5 Lab SDK

- **Flow.** JSON files in, exactly one JSON value out; no network, no
  account. Evidence verifies offline against an HMAC or public key;
  unsigned development evidence must be explicitly opted into.
  (`docs/ARCHITECTURE.md`.) Nothing leaves the host in this surface.

## 3. Retention and deletion map

| Data class | Location | Retention | Deletion mechanism |
|---|---|---|---|
| CLI sessions, audit JSONL, evidence | `~/.dirgha` on the workstation | Local disk policy | `undo`/`compact`/file removal by the operator |
| Telemetry events / crash bundles (server-side) | Telemetry endpoint | 90 days rolling (then aggregated); crash bundles 30 days | Server-side purge after window; user can `dirgha telemetry disable` at any time |
| Audit-sync records | Gateway `api.dirgha.ai` (or `DIRGHA_GATEWAY_URL`) | Not verifiable from this tree — the receiving route is not in this repository | `dirgha telemetry disable`, `DIRGHA_TELEMETRY=0` or `dirgha logout` stops new pushes; existing rows are the gateway operator's to purge |
| Control-plane users, sessions, tokens, memberships | SQLite `users`, `sessions`, `api_tokens`, `workspace_members` | Session TTL `DIRGHA_SESSION_TTL_HOURS` (default 168); expired sessions stop authenticating and dead rows are swept after `DIRGHA_RETENTION_ACCESS_DAYS` (default 30); users and memberships have no automatic retention | Token revoke (row retained for audit); SCIM deprovision removes membership + revokes sessions; retention sweep deletes dead sessions, expired invites and expired share tokens |
| Policies, traces, scans, approvals | SQLite `policies`, `traces`, `scans`, `approvals` | Expired approvals are swept after a grace window (`DIRGHA_APPROVAL_RETENTION_GRACE_SECONDS`, default 24 h); policies, traces and scans have no automatic retention/purge, and traces are append-only at the API layer (no delete route, no TTL job) | Targeted deletes for policies/run records; otherwise export-then-delete the database |
| Pilot records | SQLite pilot tables | Explicit only: admin purge after `DIRGHA_PILOT_RETENTION_DAYS` (default 365), preview + confirm, ≤500/batch, never open requests; the run itself is recorded | `POST /api/v1/pilot/retention/purge` (admin only); export via pilot audit endpoint first if needed |
| Workspace files + history | Volume `workspaces/<id>/`, `workspace-history/<id>.json` | Operator policy | Deleting the workspace directory + database rows; full erasure = deleting the database file + volume |
| Backups | Operator-chosen path (SQLite backup / volume tar) | Operator schedule; backup file is unencrypted, so it inherits the destination's encryption | Delete the backup file; to erase a decommissioned volume, use full-disk encryption + key destruction |

*Sources:* `packages/control-plane/README.md` "Audit export and
retention", "Persisted rate limits and automatic retention" and "Pilot OS";
`docs/privacy/DATA-RESIDENCY.md` §3;
`docs/privacy/CLI-TELEMETRY.md`; `deploy/compose/README.md` "Backup and
restore"; `docs/pilot-operations.md`.

## 4. What is *not* in this flow (negative statements)

- **No hosted SaaS in this tree.** The repository contains server code,
  not a running multi-region service; any separately contracted hosted
  offering needs its own region/sub-processor list. Self-hosted data does
  not transit a Dirgha relay in the control-plane code path.
  (`docs/privacy/DATA-RESIDENCY.md` §4.)
- **No outbound calls from evidence verification, the pilot pipeline,
  or the Lab SDK.** Those modules have no network/send code; verification
  is local everywhere. (`docs/privacy/DATA-RESIDENCY.md` §4;
  `packages/control-plane/README.md`.)
- **No automatic usage-telemetry upload** and no model training call in
  this repository. Usage telemetry needs opt-in and carries a minimal
  field list; model training, if any, is governed by the configured
  provider's terms, not by this code. Audit sync is opt-in per gateway and
  off by default: it runs only when the telemetry toggle is on and the
  current gateway is opted in (§2.1 "Audit sync"), and `dirgha telemetry
  disable`, `DIRGHA_TELEMETRY=0` or `dirgha logout` ends it.
  (`docs/privacy/CLI-TELEMETRY.md`; `docs/AGENT-INTEGRATION.md` §7.)
