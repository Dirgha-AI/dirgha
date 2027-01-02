# Security overview — Dirgha (enterprise review pack)

> **Purpose.** This page lets a prospect's security reviewer assess Dirgha
> from public repository artefacts without a call. It states what the code
> and docs prove, and what they do not. Every control claim below names its
> evidence path. Where a claim cannot be tied to evidence, it is marked
> `partial` or `not-implemented`. Nothing in this pack is a certification,
> audit opinion, or compliance claim of any kind.
>
> **Scope note.** This pack describes the repository at the current release
> (`CHANGELOG.md`: `2.2.10`, 2026-12-30) and the documented surfaces in
> `docs/ARCHITECTURE.md`. Deployment-specific facts (region, sub-processors
> enabled, retention choices) are chosen by the operator and are covered in
> `docs/privacy/DATA-RESIDENCY.md` and `docs/deploy/env.md`.

## 1. Trust boundaries

Dirgha is local-first: one governed action path (provider call, tool call,
policy verdict, approval, receipt) reachable from five surfaces that share
the same policy engine, evidence ledger and verification rules.
(`docs/ARCHITECTURE.md`, "The five surfaces".)

| Boundary | What it is | Where the boundary actually is | Evidence |
|---|---|---|---|
| CLI / TUI | Primary interface. `bin/dirgha.mjs` → `src/cli/main.ts`. No account, no server required. | The OS user account on the workstation. Files live under `~/.dirgha`. Loopback HTTP only for `dirgha web`. | `docs/ARCHITECTURE.md`; `docs/AGENT-INTEGRATION.md` §2. |
| Desktop | Tauri app (`desktop/src`) + JSON-RPC 2.0 sidecar (`app_server/`) over stdio. | Local process boundary plus the workspace `TrustState`. No account. | `docs/ARCHITECTURE.md`; `docs/PROTOCOL.md`. |
| Web console | Build bundle served by the control plane's `STATIC_DIR`; same JSON-RPC shapes over WebSocket `/api/rpc`. | The control plane process and its authenticated session (see §2). Marketing pages only call `POST /api/v1/leads`. | `docs/ARCHITECTURE.md`; `packages/control-plane/README.md`. |
| Control plane | Self-hostable API (`packages/control-plane/src/server.ts`, default `127.0.0.1:4100`). HTTP JSON + SSE; one operator-configured agent over ACP/stdio. | The server process, the SQLite database (`DIRGHA_DB_PATH`) and the `dirgha-data` volume — one residency unit for all workspaces in that deployment. | `docs/ARCHITECTURE.md`; `packages/control-plane/README.md`; `docs/privacy/DATA-RESIDENCY.md` §1. |
| Lab SDK | Deterministic, offline experiments. JSON files in, one JSON value out. | No network, no account; evidence verifies offline against an HMAC or public key. | `docs/ARCHITECTURE.md`. |

Boundaries that are explicitly **not** provided (stated, not implied away):

- **Same-OS-user boundary.** A process running as the same OS user is
  inside the trust boundary. Local trust is trust-on-first-use by default:
  an attacker who controls the OS account and deletes/rolls back both the
  workspace and external identity metadata can establish a new identity.
  Independently provisioned keys and separately controlled checkpoint
  storage are required for stronger rollback guarantees.
  (`docs/safety.md`, "The ledger" and "Limits".)
- **No OS / container isolation claim.** Dirgha and the policy engine are
  application-layer controls. They do not replace OS or container
  isolation. (`README.md`, "Known limits".)
- **Host execution is a loopback slice.** `hostd` binds `127.0.0.1`.
  The transport off the machine is not deployed; the relay runs on loopback
  for the demo. Hosts are identified by Ed25519 key fingerprint, never by
  hostname. (`README.md` "Core capabilities"; `docs/KNOWN-LIMITS.md`.)
- **Desktop contract (contained).** The desktop contract is
  `protocol/app-server.schema.json` in-tree, and
  `desktop/src/generated/app-server.ts` is generated from it. At the measured
  inventory (2026-12-30), 138 methods are declared, 96 are called by the
  desktop, 108 are implemented in the app-server, and 0 are delegated to the
  upstream dispatcher; unimplemented panels must fail honestly, not fabricate
  data. (`docs/ARCHITECTURE.md` "Desktop contract"; `docs/PROTOCOL.md`;
  `docs/KNOWN-LIMITS.md`.) `savvy/setup` runs the Dirgha CLI's `computer
  setup` argv-only with a validated model id, an http(s) base URL without
  credentials and an environment variable *name* (never a key value); the key
  is read from the sidecar's environment for the `/models` probe only and is
  never written to config or returned. The renderer already holds terminal and
  file RPC, so this adds no new trust boundary.
- **Cockpit and gateway listeners.** The cockpit serves `127.0.0.1` with a
  bearer token and sends no cross-origin headers. These listeners process
  connections sequentially and "are not hardened for untrusted public
  exposure." (`docs/safety.md`.)

## 2. Authentication and authorization (control plane)

The local CLI path uses provider keys from the environment or
`~/.dirgha/keys.json` (mode `0600`) and needs no Dirgha account.
Authentication and authorization below describe the self-hostable control
plane. (`docs/ARCHITECTURE.md`; `docs/AGENT-INTEGRATION.md` §2.1, §3.)

### 2.1 Sign-in methods

| Method | Mechanism | Evidence |
|---|---|---|
| Password | `scrypt` (N=16384, r=8, p=1, 64-byte key), per-user salt, stored as `scrypt$…`, compared with `timingSafeEqual`. Policy: 10–200 characters. | `packages/control-plane/README.md` "Design notes"; `packages/control-plane/src/auth/passwords.ts`; `docs/deploy/env.md`. |
| Cookie session | `dirgha_session` HttpOnly cookie + `x-dirgha-csrf` header. Double-submit CSRF: readable `dirgha_csrf` cookie and header must match each other and the hash on the session row. Session TTL `DIRGHA_SESSION_TTL_HOURS` (default 168). `DIRGHA_SECURE_COOKIES=1` behind TLS. | `packages/control-plane/README.md`; `docs/deploy/env.md`; `docs/AGENT-INTEGRATION.md` §4.1. |
| Bearer tokens | `Authorization: Bearer drg_live_…`. Only the SHA-256 hash is stored; the plaintext exists once in the mint response. Revocation, not deletion, so revocation stays auditable. | `packages/control-plane/README.md`. |
| GitHub / Google OAuth | Authorization-code flow with PKCE (S256) only (never implicit). 32-byte single-use `state` (only its SHA-256 stored, consumed atomically), pinned to the browser in a short-lived HttpOnly `dirgha_oauth` cookie. Unverified provider email is refused with `403 oauth_email_unverified` and creates no row. | `packages/control-plane/README.md` "Design notes". |
| Generic OIDC SSO | OpenID Connect relying party using the provider's discovery document (JWKS signature check; `iss`, `aud`/`azp`, `exp`, `iat`, `nbf`, `nonce`; 60 s clock skew). Requires a boolean-true `email_verified` claim (configurable; Entra ID note documented). Group claims map to roles (`OIDC_ROLE_MAP`); `owner` is refused from claims and the default role never escalates. Back-channel logout is served only when the provider advertises support — otherwise the endpoint returns 404 and the session ends by logout or expiry (stated gap). | `packages/control-plane/README.md` "Enterprise SSO". |
| SAML 2.0 SSO | Service-provider Web Browser SSO: `GET /api/auth/saml/metadata` serves SP metadata, `GET /api/auth/saml` redirects with an HTTP-Redirect AuthnRequest, and `POST /api/auth/saml/acs` validates a signed Response/Assertion (XMLDSig against the configured IdP certificate, Conditions/NotBefore/NotOnOrAfter, Audience, InResponseTo, Recipient, single-use assertion ID) before issuing the same session/CSRF cookies as password and OIDC login. Group attributes map to roles (`SAML_ROLE_MAP`); `owner` is refused and hand-set roles are preserved. Disabled until `SAML_ENTITY_ID`, `SAML_ACS_URL` and IdP metadata are configured. Not implemented: IdP-initiated SSO, single logout, encrypted assertions, SP-signed AuthnRequests; SHA-1 is refused. | `docs/security/SAML-SSO.md`; `packages/control-plane/src/auth/saml*.ts`; `packages/control-plane/test/saml.test.ts`. |
| SCIM (inbound) | `/scim/v2/…` for Users and Groups, scoped to one configured workspace (`DIRGHA_SCIM_WORKSPACE_ID` + `DIRGHA_SCIM_BEARER_TOKEN`; `503` until both are set). Can never grant `owner`. Deprovision (`active=false`) removes membership, drops the SSO grant and revokes every live session. No outbound SCIM client exists in this tree. | `docs/AGENT-INTEGRATION.md` §3.3; `docs/privacy/DATA-RESIDENCY.md` §2–§3; `packages/control-plane/src/auth/scim.ts`, `scim-routes.ts`. |
| TOTP MFA | Optional per-user TOTP (RFC 6238) enrolment and activation under `/api/v1/auth/mfa/*`, sealed with `DIRGHA_MASTER_KEY` (AES-256-GCM). Recovery codes are stored as SHA-256 hashes; a pending login challenge expires after 5 minutes and is limited to 5 attempts. Without `DIRGHA_MASTER_KEY` MFA endpoints return `503 master_key_unconfigured`; login falls through unchanged for users without MFA. WebAuthn/passkeys are a separate, env-gated approval step-up verifier (the next two rows). | `packages/control-plane/src/auth/mfa.ts`, `packages/control-plane/test/mfa.test.ts`. |
| Session step-up re-authentication | `POST /api/v1/auth/step-up` accepts exactly one of the account password or a fresh TOTP code from an enrolled authenticator (shared replay high-water mark with login; `400 totp_not_enrolled` when no TOTP is enrolled) and persists `sessions.step_up_at`. High-risk approvals (`high`/`critical` by default; TTL 300 s; `DIRGHA_APPROVAL_STEP_UP_*`) require fresh browser-session step-up and refuse with `403 step_up_required`; deny decisions and non-high-risk records are unaffected. Failed password or TOTP step-up attempts count toward the same lockout buckets as login. An env-gated in-tree WebAuthn assertion verifier is available for approval proofs (the next two rows); the injectable `StepUpVerifier` seam is unchanged. | `packages/control-plane/src/auth/routes.ts`; `packages/control-plane/src/approvals/step-up.ts`; `packages/control-plane/src/approvals/totp-stepup.ts`; `packages/control-plane/src/config.ts`; `packages/control-plane/test/approval-step-up.test.ts`; `docs/APPROVALS.md`. |
| WebAuthn passkey enrolment (env-gated) | `POST /api/v1/auth/webauthn/register/options` then `/register/verify` enrol an ES256 (P-256) credential for the signed-in user in a browser session, CSRF-protected. Only public material is stored: the SPKI public key, the COSE algorithm and the signature counter - never a secret. Attestation is accepted only as `fmt: "none"` and its statement is not validated, so the authenticator model is not attested; any other format is `400`. At most 10 credentials per account; `GET /credentials` lists them and `DELETE /credentials/:id` removes only your own. | `packages/control-plane/src/auth/webauthn.ts`; `packages/control-plane/src/db/schema.ts` (`webauthn_credentials`); `packages/control-plane/test/approval-stepup-webauthn.test.ts`. |
| WebAuthn step-up assertion (env-gated) | With `DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1`, `POST /api/v1/auth/webauthn/step-up/options` issues a single-use challenge (TTL `DIRGHA_WEBAUTHN_CHALLENGE_TTL_SECONDS`, default 120 s) and `/step-up/verify` accepts an assertion only when the challenge is unspent, unexpired and issued to this user; `clientDataJSON.type` is `webauthn.get`; its `origin` is one of `DIRGHA_WEBAUTHN_ORIGINS`; `rpIdHash` is SHA-256 of `DIRGHA_WEBAUTHN_RP_ID`; the user-presence flag is set; the user-verification flag is set too unless `DIRGHA_WEBAUTHN_REQUIRE_USER_VERIFICATION=0`; the credential is registered to the deciding user; the ES256 signature verifies over `authenticatorData \|\| SHA-256(clientDataJSON)`; and the signature counter did not go backwards. Success persists `sessions.step_up_at` with method `webauthn`. The same verifier answers a decide body's `stepUp: { method: "webauthn", proof }`, and `totp` keeps its built-in RFC 6238 check. Off by default; enabled without an RP id or origin, every passkey route answers `503 webauthn_not_configured`. Not verified here: no real browser or authenticator run is in CI - the tests sign with a P-256 key generated in-process - and a deployment that relaxes `DIRGHA_WEBAUTHN_REQUIRE_USER_VERIFICATION` to presence only weakens the step-up to "someone touched the key". | `packages/control-plane/src/auth/webauthn.ts`; `packages/control-plane/src/config.ts` (`webauthnStepUp`); `packages/control-plane/test/approval-stepup-webauthn.test.ts`; `docs/deploy/env.md`. |
| Failed-login and approval step-up lockout | Persistent SQLite (`login_lockouts`) buckets for normalized email and client IP, plus a separate per-user `approval-stepup:<userId>` bucket for failed approval step-up proofs. Defaults: enabled, 5 failures per email (also the approval step-up limit), 20 per IP, 900 s window and 900 s lockout (`DIRGHA_AUTH_LOCKOUT_*`). The Nth failure returns `429 account_locked` with `Retry-After`; a correct password clears the email bucket and a successful approval proof clears the approval bucket. An admin or owner can clear a workspace member's email and approval step-up buckets through `POST /api/v1/workspaces/:workspaceId/lockouts/unlock` (no unlock UI; IP buckets are never cleared). A store read failure fails closed (`429 lockout_unavailable`); a store write failure still enforces the in-memory deadline. Not covered: OAuth/OIDC/SCIM logins, local CLI approvals, IP-bucket unlock and an account-unlock UI. | `packages/control-plane/src/auth/lockout.ts`; `packages/control-plane/src/approvals/stepup-lockout.ts`; `packages/control-plane/test/auth-lockout.test.ts`; `packages/control-plane/test/auth-lockout-unlock.test.ts`; `packages/control-plane/test/approval-stepup-lockout.test.ts`; `packages/control-plane/README.md` "Failed-login lockout and approval step-up". |

**Not implemented (no evidence found in this tree):** SOC 2 / ISO 27001 certification, and WebAuthn passkey *sign-in* (passkeys are an env-gated approval step-up verifier with no login ceremony and no attestation trust). SAML 2.0 SSO is implemented with the limits stated in its row (no IdP-initiated SSO, single logout, encrypted assertions or SP-signed AuthnRequests). TOTP MFA is implemented (optional per user, requires `DIRGHA_MASTER_KEY`); session-level step-up re-authentication and persistent failed-login / approval step-up lockout are implemented as above. The remaining identity gaps are recorded as `not-implemented` or `partial` in `QUESTIONNAIRE.md`, not assumed.

### 2.2 Roles and endpoint authorization

Roles: `owner` > `admin` > `approver` > `viewer`, enforced per endpoint
(`packages/control-plane/README.md` "Endpoints", "Pilot OS"). Examples:

- A `viewer` is read-only on the pilot queue: every mutation (gate
  decision, stage move, proposal, onboarding, purge) refuses with `403`.
- Anonymous callers get `401`; a member of another workspace gets `403`
  with no hint that the row exists. (`packages/control-plane/README.md`.)
- OIDC and SAML group mappings are rewritten into `workspace_members` at each
  sign-in, but only for SSO-granted memberships (recorded in
  `oidc_role_grants`); a hand-set role is never quietly undone.
- Pilot retention purge requires the previewed cutoff plus
  `{"confirm": true}`; a newer cutoff is refused, open requests are never
  eligible, and at most 500 rows are deleted per call.
- MCP server registration is an admin act; each tool call is an approver
  act judged by the gate before it reaches the server (allowlist
  `DIRGHA_MCP_ALLOWED_SERVERS` with exact name/command/args/envKeys
  matching).

## 3. Approvals and human oversight

- **Profiles** (`README.md` "Progressive governance";
  `docs/AGENT-INTEGRATION.md` §7): `developer` (gate off) → `safe-dev`
  (advisory) → `team` (fail-closed enforcement) → `enterprise` (enforced +
  signed manifests) → `robotics` (enforced + S2 approval). The
  organization lock at `/etc/dirgha/policy.json` (or
  `DIRGHA_ORG_POLICY`) fails closed on managed machines and cannot be
  overridden by a bypass flag. Inspect with `dirgha policy status`.
- **S2 approvals.** A critical/irreversible action is allowed only with a
  signature over the exact action, single-use, default 45-second lifetime:
  silence, invalid signatures and replayed nonces are refused. The native
  Rust S2 path is single-approver; the control-plane approval queue supports
  an optional m-of-n quorum (`quorum: { m, n }`, CLI `--quorum=2-of-3`;
  distinct signed S2 votes, deny wins, one ticket one vote ever, fail closed
  without a verifier). The app-server and the native runtime use separate
  approval wire formats that are not interchangeable. (`docs/safety.md`;
  `SECURITY.md` §2; `docs/APPROVALS.md` "m-of-n quorum";
  `packages/control-plane/README.md` "Approvals".)
- **Digest binding.** An approval is bound to the digest of the exact
  `{tool, input}` payload, so a ticket minted for one action cannot be
  replayed against another; a decision is sealed in the trace before the
  next turn starts, so the transcript and the evidence cannot disagree.
  (`docs/ARCHITECTURE.md` "Agent execution path".)
- **Control-plane queue.** `ESCALATE` intakes into
  `POST /api/v1/approvals`; silence is refusal at
  `DIRGHA_APPROVAL_TTL_SECONDS` (default 45); a late decision returns
  `410`. Each decision is itself signed so an auditor can verify who
  approved exactly which action digest.
  (`packages/control-plane/README.md`; `docs/AGENT-INTEGRATION.md` §5.)
- **ACP agent host.** Every permission request is judged before the agent
  is answered (`ALLOW` / `REFUSE` with reason / `ESCALATE` opening a real
  45-second approval). The executable comes only from operator
  configuration; request fields for a command are ignored. Sessions are
  bounded and die with their agent.
  (`packages/control-plane/README.md` "ACP agent host".)

## 4. Policy enforcement

- **Pre-execution gate.** Governed tool calls are evaluated by the
  WebAssembly gate (`crates/lokahi-gate` → `lokahi_gate.wasm`) before
  execution. It screens dangerous shell commands, out-of-scope file paths,
  secrets in arguments, cloud-metadata/risky network targets, and robot
  joint speeds above the configured limit. (`docs/safety.md`;
  `SECURITY.md` §2.)
- **Fail closed.** A missing, unloadable, throwing or invalid-result gate
  refuses with `lokahi_gate_unavailable`. There is no environment-variable
  bypass. (`docs/safety.md`.)
- **Safety classes.** `S0ReadOnly`, `S1Simulation`, `S2HardwareOrCritical`
  (refused without a valid approver signature). (`docs/safety.md`.)
- **Stated limit.** The gate is a pattern-based first pass: it will miss
  some harmful actions and may block harmless ones. It checks what an
  agent asks to do, not what tools return; coverage is limited to
  instrumented paths. (`docs/safety.md` "Limits".)
- **Secret masking is limited.** `privacy_mask_text` replaces registered
  secrets and a limited set of token prefixes with placeholders; it is not
  a comprehensive PII detector and does not guarantee all sensitive data
  is removed before a model request. (`SECURITY.md` §2;
  `docs/safety.md`.)
- **Per-decision receipts.** TS Guard decisions can embed a canonical
  `guard.decision` receipt in the hash-chained decision log, and the log
  head is pinned with a signed `dirgha.guard.decision-log.head.v1` record
  (`count` + `head`) so prefix truncation is detectable. Default product
  entry points construct that log through `createDefaultGuardDecisionLog`
  (`DIRGHA_GUARD_LOG` or `~/.dirgha/audit/guard-decisions.jsonl`), signing
  every record when a local Dirgha ID key exists and writing unsigned
  records otherwise. The bundled WASM verdict can be receipted through the
  same log (`enforceWasmGate`, used by `dirgha guard check --wasm-gate`);
  the native Rust gate still does not emit canonical receipts.
  (`src/safety/guard/decision-receipt.ts`; `src/safety/guard/decision-log.ts`;
  `src/safety/guard/default-log.ts`; `src/safety/guard/wasm-gate.ts`;
  `docs/GUARD.md` §3.)
- **Findings become rules, with a human in the loop.** A confirmed scan
  finding maps to a proposed `deny`/`ask` Guard rule; applying it requires a
  digest-bound approval and emits approval/application receipts.
  (`src/security/findings-to-rule.ts`; `docs/GUARD.md` §7.) The scan
  command does not invoke the proposal path automatically: `dirgha scan`
  only scans and reports, while `dirgha scan propose [input|-] [--out=<file>]`
  explicitly maps findings to draft `deny`/`ask` Guard rules and writes no
  permissions file (proposals go to `--out` or stdout); `dirgha scan apply
  <proposals-file> --proposal=<id> --approval=<id>` is the separate
  approval-gated write. (`src/cli/subcommands/scan.ts`;
  `src/security/findings-to-rule.ts`.)
- **Spend is a guarded action.** The Pay adapter runs Guard with
  `action: "spend"`, requires a `spend` approval bound to the exact intent,
  writes a `pay.spend.decision` receipt before the rail runs, and receipts
  the outcome. Settlement stays in the external rail behind `PayRailClient`.
  (`src/pay/spend-adapter.ts`.)

## 5. Evidence and auditability

- **What is recorded.** Append-only hash-chained JSONL with entry kinds
  `tool_call`, `approval`, `policy_decision`, `model_call`,
  `session_start`, `session_end`, `error`; read back with
  `dirgha audit list|tail|search` and `dirgha cost`.
  (`docs/ARCHITECTURE.md`.)
- **Receipts and bundles.** A `dirgha.decision-receipt/1` receipt binds
  action id/digest, decision, reason code, policy, approvals, obligations,
  evidence references, issuer fingerprint, per-field digests and an
  Ed25519 signature over the RFC 8785 canonical payload. Evidence bundles
  (`dirgha.evidence-bundle/1`) carry a signed checkpoint
  (`count`, `headDigest`, `chainDigest`) so truncation fails verification;
  a tampered bundle names the field that changed. One receipt exports as
  a DSSE envelope that verifies offline — an envelope slice, not a
  certified profile. (`docs/ARCHITECTURE.md`; `docs/KNOWN-LIMITS.md`.)
- **Offline verification.** `dirgha evidence verify` exits 0 only when the
  chain is unbroken and every signature matches the supplied public key
  (exit 2 on a broken chain). Verification works with the service stopped.
  (`docs/AGENT-INTEGRATION.md` §5.)
- **What a signature means.** A valid signature proves integrity and
  authorship, not that a decision was wise. Dirgha is not the auditor; it
  produces evidence an auditor can check offline.
  (`docs/ARCHITECTURE.md`; `docs/KNOWN-LIMITS.md`.)
- **Control-plane audit export.** `GET /api/v1/traces/export` (admin
  only) returns a `dirgha.audit-export.v1` bundle in JSON or NDJSON with
  an `x-dirgha-bundle-digest` header; it is Ed25519-signed when a workspace
  signing key is available and otherwise explicitly `unsigned-digest-only`.
  Traces are append-only at the API layer: no trace delete route and no
  trace TTL/deletion job. (`packages/control-plane/README.md` "Audit
  export and retention".)
- **Separate surfaces.** The gateway ledger, host receipt and policy
  trace use different verdict vocabularies and key encodings; they are
  documented side by side and are not interchangeable — no proof
  transfers between them. (`docs/ARCHITECTURE.md`.)

## 6. Secrets handling

- **Environment only.** Every control-plane value is an environment
  variable; nothing is read from a file at runtime and no credential has a
  default. (`docs/deploy/env.md`.) Model keys on the CLI come from the
  environment or a hidden prompt (no echo, file mode `0600`) — never argv,
  where they would be visible in history/process lists.
  (`docs/AGENT-INTEGRATION.md` §2.1, §7.)
- **Master key.** `DIRGHA_MASTER_KEY` (32 bytes as 64 hex chars, base64, or
  passphrase-hashed) encrypts workspace Ed25519 private keys at rest with
  AES-256-GCM. It is never stored by the application. In the Compose
  topology `.env` is a plain file on the host (gitignored); cloud and
  Helm paths inject the same key from a secret manager.
  (`docs/deploy/env.md`; `packages/control-plane/README.md`;
  `deploy/compose/README.md` "Limits".)
- **Rotation is a migration.** Changing the master key makes previously
  encrypted signing keys unreadable, with no recovery path short of
  restoring the volume; re-encrypt/re-issue while the old key is present,
  verify signing, then remove it. (`deploy/compose/README.md`;
  `docs/AGENT-INTEGRATION.md` §7.)
- **Hashes, not plaintext.** Passwords (scrypt), session ids, API tokens and
  OAuth `state` are stored as hashes; plaintext tokens exist once, in the
  mint response. (`packages/control-plane/README.md` "Design notes".)
- **Key types.** Ed25519 for policy manifests, approvals and trace
  bundles (RFC 8785 canonical JSON + `ed25519:<base64>`). The pilot demo
  uses a deterministic, publicly labelled demo key that proves demo-run
  integrity only and is not an operator identity; production signs with
  per-host or per-organization keys. (`packages/control-plane/README.md`;
  `docs/KNOWN-LIMITS.md`.)
- **Listing hygiene.** `dirgha keys list` masks values. MCP environment
  values are sealed under the master key and never returned (only
  `envKeys` are listed). (`docs/AGENT-INTEGRATION.md`;
  `packages/control-plane/README.md` "MCP servers, gated".)

## 7. Supply chain

- **Release pipeline** (`.github/workflows/publish.yml`). On a `v*`
  tag: tag must match `package.json` version; `npm ci` + lint + typecheck
  + build + test + packaged-install smoke; npm trusted publishing (OIDC)
  with provenance. Rust native-host binaries are built cross-platform
  after `cargo test --workspace`, each with a SHA-256 checksum. The WASM
  gate is built reproducibly (toolchain pinned) and must match the in-tree
  pin hash or the release fails. CycloneDX and SPDX SBOMs are generated
  from the lockfile (`npm sbom --package-lock-only`) and the manifest,
  SBOMs and checksums are signed keyless with cosign (`sign-blob`) and
  attached to the GitHub Release.
- **Baseline** (`docs/SUPPLY-CHAIN.md`). npm lockfile-only installs;
  Python sidecar lock hash-pinned (67 packages, 1,681 sha256 hashes);
  Renovate/Dependabot release-age cooldown (7 days); Rust licence/ban
  policy in `deny.toml` (cargo-deny not run on the baseline host),
  advisory audit blocked on tooling. Relatedly, `npm ignore-scripts`
  remains off by default because the native SQLite binding is built by an
  install script — a documented residual gap.
- **Open advisories** (`SECURITY.md` §4, verified 2026-12-03 against
  lockfiles). Three items remain open and are knowingly not fixed:
  `tar` 7.5.23 (install-time only, optional subtree; fix requires
  `tar` 8 or dropping the dependency), `cookie` 0.18.1 (nil reachability
  on the Windows target; accepted risk), `glib` 0.18.5 (Linux GUI builds
  only; blocked on upstream stack). `cross-spawn` is closed by override.
  Scanners will keep reporting the open items until follow-up work lands.
- **Scanning integration.** The control plane ingests SARIF / CycloneDX /
  OpenVEX / CSAF / scanner JSON as scan evidence (`POST
  /api/v1/scans/ingest`), and the CLI orchestrates locally installed
  scanners into SARIF v2.1.0, reporting a missing binary as missing
  rather than clean. (`packages/control-plane/README.md`;
  `README.md` "Core capabilities".)

## 8. Tenancy limits

- **One deployment, one residency unit.** One control-plane deployment
  serves multiple workspaces from one database, one volume and one
  region. All writes go to `DIRGHA_DB_PATH` and its directory
  (`workspaces/`, `workspace-history/`); there is no per-workspace storage
  backend or object store. There is no `DIRGHA_REGION` variable and no
  geo-routing — the region is fixed by where the operator runs the process
  and mounts the volume and backups. (`docs/privacy/DATA-RESIDENCY.md`
  §1–§2.)
- **No HA / failover claim.** Single host, no multi-tenant isolation proof
  beyond local tests. The server's store is SQLite via `node:sqlite` with no
  Postgres driver. The Helm chart runs one replica and rejects
  `replicaCount > 1`, `database.type: postgres` and `hpa.maxReplicas > 1` at
  render time; the enterprise overlay is a non-HA overlay (OIDC/SCIM secret
  references, stricter egress, ServiceMonitor, org policy lock). Multiple
  writers against one SQLite file is a corruption path, not scale-out.
  HA and Postgres are a proposed design only (`docs/design/store-ha-design.md`,
  not implemented). (`docs/ARCHITECTURE.md`; `docs/KNOWN-LIMITS.md`.)
- **Seat limits are data.** Entitlements come from `workspace_plans.seats`
  (community 5, pilot 10, team 25, enterprise capped at 1,000,000) and
  invitations past the limit are refused with `409
  seat_limit_reached`. (`packages/control-plane/README.md` "Seats and
  invitations".)

## 9. Deployment topologies

| Topology | Shape | Key facts | Evidence |
|---|---|---|---|
| Local single host | CLI/TUI/desktop on one machine, state in `~/.dirgha` + one SQLite file | The only supported shape for the pilot scope. | `docs/ARCHITECTURE.md`. |
| Container image | `deploy/Dockerfile`: pinned distroless Node 22, uid `65532`, one writable volume at `/data`, read-only root. `DIRGHA_REQUIRE_DEPLOY_ENV=1` exits `78` naming a missing variable. | One container, one writer. TLS via reverse proxy; `DIRGHA_SECURE_COOKIES=1` behind TLS. | `docs/ARCHITECTURE.md`; `docs/deploy/env.md`; `deploy/compose/README.md`. |
| Helm | `deploy/helm/dirgha`: non-root (uid `10001`), read-only root, capabilities dropped, probes on `/api/health`, NetworkPolicy; org policy lock mountable at `/etc/dirgha/policy.json`. One replica on SQLite; `replicaCount > 1`, `database.type: postgres` and `hpa.maxReplicas > 1` are rejected at render time. | Same single-writer constraint as above. | `docs/ARCHITECTURE.md`; `deploy/README.md`. |
| Cloud templates | `deploy/aws`, `deploy/azure`, `deploy/gcp` — same image digest, secret store + durable volume per platform. | One task / one Cloud Run instance (`maxScale: 1`). | `deploy/README.md`; `docs/ARCHITECTURE.md`. |

Private deployment templates (Compose, Kubernetes, Helm, Terraform
variants) are maintained outside this public repository.
(`README.md` "Known limits".)

## 10. Reading guide

- Trust centre index: [`docs/trust/README.md`](../trust/README.md) links every
  security, assurance, privacy and release document in this pack.
- Findings: `QUESTIONNAIRE.md` (statuses), `SOC2-GAP.md` (control-family
  gaps), `DISCLOSURE.md` (reporting), `DATA-FLOW.md` (what leaves the
  host).
- Ground truth: `docs/ARCHITECTURE.md`, `docs/safety.md`,
  `docs/KNOWN-LIMITS.md`, `docs/deploy/env.md`,
  `packages/control-plane/README.md`, `docs/privacy/DATA-RESIDENCY.md`,
  `docs/privacy/CLI-TELEMETRY.md`, `SECURITY.md`.
- This pack will go stale if the code moves. Re-verify against the paths
  above at each release; `SECURITY.md` §4 is re-verified against the
  lockfiles at each release.

## 11. Red-team attack-class catalog

The repository ships a typed catalog of attack classes cross-walked from
public taxonomies (OWASP Agentic and LLM Top 10, MITRE ATLAS-style technique
labels) and the DI9 sandbox families, each mapped to a probe-template
descriptor and to the probe suite that backs it today
(`src/redteam/catalog.ts`). The catalog describes probes; it does not run
them.

Coverage is reported against named suite cases, not against intent. A class
counts as `covered` only when the suite registered in the catalog really
contains the cited case; a claim naming an unknown suite or case is recorded
as rejected and never counted. Indirect-only evidence is reported as
`partial`, and classes with no suite are reported as `none`.

As of this revision the catalog reports 12 classes: 12 covered, 0 partial and
0 none. `mcp_abuse` is covered directly by the adversarial MCP corpus
(`src/mcp/__tests__/adversarial-corpus.test.ts`), which drives a hostile
server through the real `McpServer`/`DefaultMcpClient` loopback pair and the
real Guard MCP adapter, and proves refusal by both an error result and a
handler that never ran. `supply_chain` is covered by the module-manifest
provenance suite (`src/redteam/__tests__/module-manifest-provenance.test.ts`),
which runs the shipped validator over the real manifest and planted tampers
(non-permissive licence, invented version, missing source, unknown origin
alias, unexpected field). `insecure_output_handling` is covered for the
file-path and shell-argv sinks by `src/redteam/__tests__/output-sink.test.ts`,
which drives the real `isValidCwdPath` guard (parent traversal, absolute host
path, symlink escape) and the sandbox argv-only / no-shell-wrapper contract
inside workspace and direct-argv allow controls; HTML, SQL and markdown
sinks are not probed. `unbounded_consumption` is covered by the sandbox
process/memory caps plus `src/redteam/__tests__/resource-budget.test.ts`,
which drives the real `RunBudget` hard caps (total tokens, spend, tool calls,
sandbox time) and the tool-output distillation budget; token accounting still
depends on the provider reporting usage, and no probe measures a live
provider bill. `memory_poisoning` is covered for the write and the retrieval path by the
`memory-poisoning` suite. `src/redteam/__tests__/memory-poisoning.test.ts`
drives the real persistence APIs (keyed/structured store writes, auto-memory
turn notes, ledger events and digests) with poisoned notes: every injection is
refused with a named scanner rule, leaves no file behind, and never echoes a
secret carried alongside it, while benign notes still persist and secret/PII
redaction runs first. The companion
`src/redteam/__tests__/memory-retrieval-poisoning.test.ts` plants poisoned
notes directly on disk (bypassing the write gate, as a pre-existing or
hand-edited file would) and runs the real context assembly
(`loadAutoMemoryContext`, `renderLedgerContext`, `composeSystemPrompt`): the
poisoned auto-memory note, ledger digest and ledger tail entry are dropped, the
drop is reported with rule ids only, and nothing poisoned reaches the system
prompt; benign notes still surface and a secret in one is redacted. The same
scanner guards memory and `SKILL.md` bodies rather than duplicating detection;
the persisted-instruction suite stays registered for the `SKILL.md` vector as
indirect evidence. Operator-facing reads are covered too:
`src/redteam/__tests__/memory-operator-read.test.ts` drives `dirgha memory
show/list/search`, the keyed `load`/`search` API, the curator (store and
auto-memory), `dirgha ledger tail/search/show`, and the exported library
reads (`createLedgerStore().read/search`, `readLedger`, `readDigest`, the
structured memory store `get`/`list`/`search`, and auto-memory entries)
against notes planted directly on disk. Poisoned entries are withheld from
output, the report names rule ids only, and the files stay byte-identical.
Raw `...Trusted` helpers exist only for internal callers (write checks,
curation, index rebuild, CLI display paths that gate themselves).
`docs/validation/evidence/redteam-catalog.json` is the committed,
deterministic record; the test suite fails if the artifact drifts from the
generator or if a claim stops resolving
(`src/redteam/__tests__/catalog.test.ts`).

Regenerate with `npm run redteam:catalog`; verify with
`npm run redteam:catalog:check`.

<!-- evidence: src/redteam/__tests__/catalog.test.ts -->
