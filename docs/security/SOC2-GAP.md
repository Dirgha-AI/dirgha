# SOC 2 control-family gap assessment — Dirgha (no certification claim)

<!-- evidence: scripts/__tests__/release-truth.test.mjs -->

> **Disclaimer.** This page is a gap reading of public repository
> artefacts against the five SOC 2 Trust Services Categories. It is
> **not** a SOC 2 audit, not a Type I / Type II report, not an opinion, and
> not a claim that any criterion is met. Dirgha states plainly that SOC 2
> Type I and II, ISO 27001 and an independent penetration test are roadmap
> items, not yet obtained (`README.md`, "Known limits"). Evidence and gaps
> below are cited per family so an auditor can start from the repo rather
> than from this summary.

## 1. Security (CC1–CC7)

**Current evidence.**

- Change control is pinned end-to-end: tag must match `package.json`;
  `npm ci` + lint + typecheck + build + test + packaged-install smoke;
  reproducible WASM pin check; per-binary SHA-256; cosign keyless
  signing; CycloneDX/SPDX SBOM per release. (`.github/workflows/publish.yml`.)
- Identity and access: OIDC SSO, OAuth + password login, SCIM inbound
  provisioning, 4-role enforcement, per-endpoint authorization tables and
  cross-workspace `403` without row disclosure.
  (`packages/control-plane/README.md`.)
- Secrets: environment-only, no credential defaults, hashed storage
  (scrypt / SHA-256), master-key AES-256-GCM at rest, masked key
  listing. (`docs/deploy/env.md`; `packages/control-plane/README.md`.)
- Approval and policy evidence: digest-bound approvals, pre-execution
  WASM gate (fail-closed), organization lock, hash-chained signed
  receipts that verify offline. (`docs/safety.md`;
  `docs/ARCHITECTURE.md`.)
- Vulnerability handling: SARIF/CycloneDX/OpenVEX/CSAF ingest, scan
  orchestration that reports missing tools as missing, and a verified
  advisory register with reachability analysis. (`SECURITY.md` §4;
  `packages/control-plane/README.md`.)

**Gaps (missing work before an audit could succeed).**

1. TOTP MFA exists (optional per user, sealed with `DIRGHA_MASTER_KEY`,
   5-minute challenge, 5 attempts); an env-gated WebAuthn/passkey approval
   step-up verifier exists, and SAML 2.0 SP-initiated SSO is implemented
   (`docs/security/SAML-SSO.md`), but passkey sign-in and SSO-enforced MFA are
   not shipped. Session-level step-up
   re-authentication is implemented for high-risk control-plane approvals
   (browser-session password or TOTP, default `high`/`critical`, 300 s TTL;
   `packages/control-plane/src/approvals/step-up.ts`), and persistent
   failed-login and approval step-up lockout is implemented (`login_lockouts`;
   `packages/control-plane/src/auth/lockout.ts`,
   `packages/control-plane/src/approvals/stepup-lockout.ts`). Password policy
   is length-only (10-200). There is no session-anomaly detection, no
   account-unlock UI (a workspace admin/owner can unlock a member's email and
   approval step-up buckets via the control-plane API; IP buckets are not
   admin-unlockable), and no privileged-action re-authentication beyond the
   high-risk approval step-up.
2. Route rate limiting is backed by SQLite (`rate_limit_hits`, write-through
   with an in-memory fast path unless `DIRGHA_RATE_LIMIT_PERSIST=0`); there is
   no WAF, bot-management or edge abuse control in-tree.
3. The WASM gate is a pattern-based first pass with an explicit
   miss/false-block caveat; there is no penetration test or independent
   assessment to bound the miss rate.
4. No documented security-awareness program, background-check, or
   segregation-of-duties evaluation (CC1 organizational controls are
   outside a code repository by definition).
5. Three dependency advisories remain open with documented deferrals
   (`SECURITY.md` §4); any audit would test the deferral rationale and
   would expect a dated remediation plan, not an accepted-risk note.

## 2. Availability (A1)

**Current evidence.**

- Single-host shapes (Compose, Helm default, cloud templates at
  `maxScale: 1` / `replicaCount: 1`) with health probes, container
  restart, schema migrations at startup, and documented backup/restore
  (SQLite online backup + volume archive, quarterly restore drill).
  (`deploy/README.md`; `deploy/compose/README.md`;
  `docs/pilot-operations.md`.)
- The Helm chart runs one replica on SQLite and rejects `replicaCount > 1`,
  `database.type: postgres` and `hpa.maxReplicas > 1` at render time; the
  enterprise overlay is a non-HA overlay. The server store is SQLite with no
  Postgres driver, so it is not HA. HA/Postgres is a proposed design only
  (`docs/design/store-ha-design.md`, not implemented).
  (`docs/ARCHITECTURE.md`; `docs/KNOWN-LIMITS.md`.)

**Gaps.**

1. No HA, failover, leader election, read replicas, or multi-region
   recovery. One writer, one volume: host loss is downtime until the
   volume is restored elsewhere. (`deploy/compose/README.md` "Limits";)
2. No availability SLA, RPO/RTO commitment, load/performance testing
   report, or capacity plan in this tree. Performance figures are
   named-hardware measurements, explicitly "no universal SLA."
   (`docs/KNOWN-LIMITS.md`.)
3. The repository ships synthetic SLO probes and burn-rate alerts
   (`scripts/slo-synthetic.mjs`), a static status-page generator
   (`scripts/status-page.mjs`) and an incident-response runbook
   (`docs/operations/INCIDENT-RESPONSE-COMMS.md`), but no hosted
   monitoring/alerting deployment or hosted status page is in this tree;
   the operator owns detection for a self-hosted outage.
4. Control-plane listeners are sequential per connection and "not
   hardened for untrusted public exposure" — an availability-relevant
   caveat for any internet-facing deployment. (`docs/safety.md`.)

## 3. Confidentiality (C1)

**Current evidence.**

- Workspace Ed25519 private keys and sealed MCP environment values are
  AES-256-GCM ciphertext under `DIRGHA_MASTER_KEY` (environment-only,
  never stored by the app). Session/token/OAuth-state plaintext is never
  retained — only hashes. (`packages/control-plane/README.md`;
  `docs/deploy/env.md`.)
- Telemetry is opt-in only and carries a minimal field list (no prompts,
  file contents, keys or home paths) with 90-day rolling retention.
  (`docs/privacy/CLI-TELEMETRY.md`.)
- Approval payloads are digest-bound and signed; scan and trace evidence
  is hash-chained and signed for offline integrity verification.
  (`docs/safety.md`; `docs/ARCHITECTURE.md`.)

**Gaps.**

1. The application does not encrypt the database file, the volume or
   backups; encryption at rest is the operator's infrastructure control
   (full-disk encryption + secret manager). The backup tool writes an
   unencrypted database copy. (`docs/privacy/DATA-RESIDENCY.md` §3–§5.)
2. Secret masking before model requests is a limited pattern masker,
   explicitly not a comprehensive PII detector. Confidentiality of
   prompt/context rests on the operator's provider and network controls,
   not on guaranteed redaction. (`SECURITY.md` §2;
   `docs/safety.md`.)
3. No per-tenant isolation proof, no per-tenant encryption keys, no
   cryptographic erasure, no DPA/sub-processor list for a hosted service
   (the repo ships server code, not a hosted service).
   (`docs/KNOWN-LIMITS.md`; `docs/privacy/DATA-RESIDENCY.md` §4.)

## 4. Processing Integrity (PI1)

**Current evidence.**

- The governed action path (gate → approval → receipt) is deterministic
  and sealed in the trace before the next turn starts; per-action
  decision receipts, evidence bundles with signed checkpoints
  (`count`/`headDigest`/`chainDigest`), and DSSE-envelope export verify
  offline. Tampered bundles name the changed field.
  (`docs/ARCHITECTURE.md`.)
- Approval decisions are signed (who approved exactly which action
  digest); trace entries are SHA-256-chained and Ed25519-signed;
  verification is offline and works with the service stopped.
  (`packages/control-plane/README.md`.)
- Surfaces that are not interchangeable are stated: gateway ledger,
  host receipts and policy traces use different vocabularies — no proof
  transfers between them. (`docs/ARCHITECTURE.md`.)
- Pilot pipeline gates require a stored human approval before stage
  entry; proposal documents are hash-locked and immutable once sent.
  (`packages/control-plane/README.md` "Pilot OS".)

**Gaps.**

1. Processing-integrity testing of the agent loop against adversarial or
   malformed tool output is not evidenced here beyond the gate's stated
   first-pass limits (miss/false-block, no tool-return checking).
   (`docs/safety.md` "Limits".)
2. Verification failure modes (broken chain exits 2) are implemented,
   but the audit export is append-only with no deletion/TTL job — an
   auditor testing completeness and retention will find operator process,
   not code, as the control.
3. The desktop contract gap (115 declared vs 15 implemented methods)
   means parts of the desktop approval/execution path are
   unimplemented-but-labelled, not proven correct. (`docs/PROTOCOL.md`.)

## 5. Privacy (P1–P8)

**Current evidence.**

- Telemetry: off by default, ordered consent prompt (default no),
  minimal field list, hashed distinct id, 90-day retention, crash
  bundles only via explicit user action with preview. GDPR consent basis
  and DPDP 2023 consent/deletion contacts are stated.
  (`docs/privacy/CLI-TELEMETRY.md`.)
- Data residency: one documented residency unit per deployment, a
  sub-processor reachability table with per-integration data categories,
  and an operator checklist. Retention/deletion behaviours are enumerated
  honestly, including what is not implemented. (`docs/privacy/DATA-RESIDENCY.md`.)
- Pilot audit export carries no contact name, address, token or proposal
  body. (`packages/control-plane/README.md` "Pilot OS".)

**Gaps.**

1. No privacy notice beyond the telemetry page, no published DPA, no
   data-subject request (access/erasure) workflow in-tree, and no
   documented data-processing legal basis for the control plane itself.
2. A scheduled retention sweep covers expired approvals (after a grace
   window), rotated audit exports, closed rate-limit windows, elapsed
   lockouts, dead sessions/invites/share tokens, expired single-use rows,
   terminal operational rows, terminal contact submissions, billing webhook
   dedupe rows, the event replay stream and the cost ledger. It deliberately
   does not cover traces, evidence bundles, scans, run records, audit chains,
   billing orders, pilot records, users or policies; there is no
   workspace-delete endpoint and no legal-hold or deletion-audit log.
   Erasure today means operator action plus database deletion.
   (`docs/privacy/DATA-RESIDENCY.md` §3; `packages/control-plane/README.md`
   "Persisted rate limits and automatic retention".)
3. No residency attestation emitted by the application; the code cannot
   prove the volume, backup target or IdP sits in the claimed region.
   (`docs/privacy/DATA-RESIDENCY.md` §2.)
4. No child-protection, consent-withdrawal propagation, or
   purpose-limitation machinery beyond the telemetry opt-in/out.
   (`docs/privacy/CLI-TELEMETRY.md`.)

## 6. What would need to exist for a future assessment

- An independent penetration test and a SOC 2 Type I observation period
  (both already stated roadmap items in `README.md` and `docs/safety.md`).
- A required HA design (external database, multi-writer store, multi-replica
  and failover proof) must exist before any availability claim; the proposed
  design and its acceptance criteria are in `docs/design/store-ha-design.md`
  (not implemented).
- Multi-tenant isolation testing and per-tenant key/encryption design.
- Retention for the remaining data classes (traces, evidence bundles, scans,
  run records, audit chains, billing orders, pilot records, users, policies),
  workspace deletion, and subject-request workflows.
- A signed SLA and staffed 24x7 rota (the incident-response runbook, on-call
  rota template and draft SLA schedule exist in `docs/operations/`), a DPA
  with a hosted-service sub-processor list, and a dated remediation plan for
  the three open advisories in `SECURITY.md` §4.

Until then the only data-point this repo offers an auditor is the
offline-verifiable evidence chain itself: six entry kinds, signed
checkpoints, digest-bound approvals, and a verify command that fails
closed. That is the evidence. It is not a certification.
