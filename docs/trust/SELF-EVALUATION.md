# Self-evaluation report — Dirgha

<!-- evidence: scripts/__tests__/trust-artifacts.test.mjs -->

**Release pointer:** `CHANGELOG.md` 2.2.10 (2026-12-30).

**Status:** self-assessment. Not an audit, not a certification, not an opinion from a third
party. Prepared from repository artefacts on **2026-12-26**, re-verified at each release, and
superseded by the next dated copy rather than edited in place.

**Scope.** The public repository `Dirgha-AI/dirgha` at its default branch, the Control Plane
package inside it, the release pipeline in `.github/workflows/`, and the public website. Out of
scope by construction: customer-owned deployments, the model providers a customer configures,
and anything that lives only in the private workspace.

**Method.** Every control below is stated with an artefact path a reviewer can open. A control is
`Implemented` only when the path exercises it on every change; `Documented exemption` means the
risk is accepted with its reasoning recorded; `Not implemented` means there is no artefact and no
claim is made. Where a control is partly done, the table says which part is missing — a
half-implemented control marked `Implemented` is how security questionnaires become fiction.

Three deeper documents carry the detail this report summarises:

- [`docs/security/SECURITY-QUESTIONNAIRE.md`](../security/SECURITY-QUESTIONNAIRE.md) — the
  question-by-question answer pack, with the limits stated per answer.
- [`docs/security/SOC2-GAP.md`](../security/SOC2-GAP.md) — a SOC 2 control-family gap reading
  that explicitly disclaims being a SOC 2 report.
- [`SECURITY.md`](../../SECURITY.md) — disclosure policy and the open dependency-advisory register.

## 1. Governance and documentation

| Control | State | Artefact | Limit |
|---|---|---|---|
| Security policy with a reporting channel and response targets | Implemented | [`SECURITY.md`](../../SECURITY.md) | Targets are acknowledgement within 48 hours and a status update within 14 days; no publication deadline is promised |
| Public/private documentation boundary | Implemented | [`docs/PUBLIC-PRIVATE-POLICY.md`](../PUBLIC-PRIVATE-POLICY.md), enforced by `scripts/check-public-docs.mjs` | The checker covers `docs/**`, `README.md` and `AGENTS.md`; a leak pasted into a source file would not be caught |
| Claims checked against the repository | Implemented | `scripts/docs-truth.mjs`, `docs/claims-allowlist.json` | Verifies versions, tags, links and marked qualitative claims; it cannot judge whether an unmarked sentence is true |
| Documented known limits | Implemented | [`docs/KNOWN-LIMITS.md`](../KNOWN-LIMITS.md) | Maintained by hand; reviewed at release |
| Roles, ownership and decision rights | Documented exemption | [`GOVERNANCE.md`](../../GOVERNANCE.md), [`CODEOWNERS`](../../CODEOWNERS) | A one-team project; segregation of duties is a person-level arrangement, not an enforced control |
| Security-awareness training, background checks | Not implemented | — | Outside a code repository. Recorded here so an auditor sees it named rather than absent |

## 2. Identity, authentication and access

| Control | State | Artefact | Limit |
|---|---|---|---|
| Session authentication with CSRF and `HttpOnly` cookies | Implemented | `packages/control-plane/src/auth/`, [`docs/security/OVERVIEW.md`](../security/OVERVIEW.md) | — |
| Password storage with a salted memory-hard hash | Implemented | `packages/control-plane/src/auth/passwords.ts` | Password policy is length-only (10–200) |
| Time-based one-time-password second factor | Implemented, optional | `packages/control-plane/src/auth/mfa.ts` | Not enforced per organisation; WebAuthn/passkey step-up is available behind `DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1` for approval decisions (no passkey sign-in); SAML 2.0 SSO is implemented (SP-initiated only) |
| Role-based authorisation on every endpoint | Implemented | `packages/control-plane/README.md`, per-endpoint authorisation tables | Four roles with workspace scoping; no attribute-based policies |
| Failed-login and step-up lockout | Implemented | `packages/control-plane/src/auth/lockout.ts`, `packages/control-plane/src/approvals/stepup-lockout.ts` | IP buckets are not administrator-unlockable |
| Step-up re-authentication for high-risk approvals | Implemented | `packages/control-plane/src/approvals/step-up.ts` | Applies to `high`/`critical` approvals, not to every privileged action |
| Single sign-on and SCIM provisioning | Implemented | `packages/control-plane/README.md`, [`docs/security/SAML-SSO.md`](../security/SAML-SSO.md) | OIDC and SAML 2.0 (SP-initiated Web Browser SSO; no IdP-initiated SSO, single logout, encrypted assertions or SP-signed AuthnRequests); inbound SCIM provisioning only (no outbound SCIM client) |
| Managed key store or hardware security module for signing keys | Not implemented | — | Keys are sealed at rest with a master key from the environment; there is no HSM or cloud KMS |
| Session-anomaly detection | Not implemented | — | — |

## 3. Change management and release integrity

| Control | State | Artefact | Limit |
|---|---|---|---|
| Test, lint and type gates on every push | Implemented | [`.github/workflows/ci-heavy.yml`](../../.github/workflows/ci-heavy.yml) | A skipped or cancelled job is not a pass in the release process |
| Tag must match the published version | Implemented | [`.github/workflows/publish.yml`](../../.github/workflows/publish.yml) | Checked in the npm publish job, which runs after the GitHub Release job; a mismatched tag fails the npm publish but the release assets are already created |
| Reproducible WASM artefact pinned by digest | Implemented | `publish.yml` wasm job, [`docs/release/wasm-reproducibility.md`](../release/wasm-reproducibility.md) | The pin is a digest comparison, not a bit-for-bit rebuild of every native binary |
| Checksum manifest and signatures on release assets | Implemented | `publish.yml`, `SHA256SUMS.txt`, `.sig` and `.pem` for the SBOMs and checksum manifest | Keyless Sigstore signatures bind to the workflow identity; they do not prove the source was reviewed. Native binaries and the WASM artefact are covered by the signed manifest, not signed individually |
| Build provenance for the published package | Implemented | `npm publish --provenance` in `publish.yml`, [`docs/trust/SLSA-BUILD-L2.md`](SLSA-BUILD-L2.md) | Level 2 claimed; Level 3 not claimed |
| Independent review before merge | Implemented | [`GOVERNANCE.md`](../../GOVERNANCE.md), [`CONTRIBUTING.md`](../../CONTRIBUTING.md); branch protection (required status checks) | Branch protection enforces the required CI checks, not an approving review; review is a documented process, and reviewers are project members, not an outside firm |

## 4. Vulnerability and dependency management

| Control | State | Artefact | Limit |
|---|---|---|---|
| Open-advisory register with reachability reasoning | Implemented | [`SECURITY.md`](../../SECURITY.md) §4 | Re-verified at release; entries can lag upstream advisories between reviews |
| Lock-file-only installs in CI | Implemented | `npm ci` in every workflow, [`docs/SUPPLY-CHAIN.md`](../SUPPLY-CHAIN.md) | Lifecycle scripts still run during dev and CI installs; a hard `ignore-scripts` breaks the native binding the offline suite needs |
| Update cooldown on dependency bots | Implemented (configuration) | `renovate.json`, `.github/dependabot.yml` | Takes effect when the bot runs; no run evidence is committed |
| Rust licence, ban and source policy | Implemented (configuration) | `deny.toml` | `cargo-deny` enforcement is not wired into CI on every push |
| Python dependency hashes | Implemented | `desktop/sidecar-requirements.lock` | The desktop sidecar only; the root project is Node |
| Software bill of materials per release | Implemented | CycloneDX and SPDX assets on every release | Describes the locked dependency tree, not the native toolchain that produced binaries |
| Static analysis of first-party code on every push | Partial | `npm run lint` and `npm run typecheck` in [`.github/workflows/ci-heavy.yml`](../../.github/workflows/ci-heavy.yml); nightly [`.github/workflows/redteam-selfaudit.yml`](../../.github/workflows/redteam-selfaudit.yml) runs the arniko-audit scanner library and built-in secret scanner corpora | No security scanner runs over first-party code on every push; the red-team self-audit is nightly and scores its corpora, not the repository |
| Fuzzing of the policy gate | Not implemented | — | No continuous fuzzing harness exists |

## 5. Cryptography

| Control | State | Artefact | Limit |
|---|---|---|---|
| Ed25519 signatures over receipts and logs | Implemented | `crates/native-host`, [`docs/safety.md`](../safety.md) | Offline verification proves integrity, not the honesty of the signer |
| Hash chains over decision logs | Implemented | [`docs/safety.md`](../safety.md) | Tamper detection, not tamper prevention |
| Authenticated encryption for sealed values | Implemented | `packages/control-plane/` master-key AES-256-GCM | Key custody is the operator's responsibility |
| Documented cryptographic inventory and post-quantum position | Implemented | [`docs/PQC-KEM-ASSESSMENT.md`](../PQC-KEM-ASSESSMENT.md), `crates/dirgha-core/src/ml_dsa.rs` | ML-DSA-44/65 signatures are implemented for the signed-algorithm dispatch; ML-KEM key exchange remains an assessment, not a migration |
| Key rotation automation | Not implemented | [`docs/AGENT-INTEGRATION.md`](../AGENT-INTEGRATION.md) §Secrets | Rotation is a documented manual procedure (master-key rotation is a migration); no automation |

## 6. Logging, monitoring and incident response

| Control | State | Artefact | Limit |
|---|---|---|---|
| Structured local logs and trace records | Implemented | [`docs/OBSERVABILITY.md`](../OBSERVABILITY.md) | Local by default; no hosted correlation |
| Operator SLO endpoint with latency and error counters | Implemented | [`docs/operations/SLO.md`](../operations/SLO.md) | Per-deployment; no central fleet view |
| On-call and incident procedure | Documented | [`docs/operations/INCIDENT-RESPONSE-COMMS.md`](../operations/INCIDENT-RESPONSE-COMMS.md), [`docs/operations/ONCALL-ROTA.md`](../operations/ONCALL-ROTA.md), [`docs/operations/SLA-SCHEDULE.md`](../operations/SLA-SCHEDULE.md), [`docs/pilot-operations.md`](../pilot-operations.md) §7 | Company-wide runbook, rota template and draft SLA schedule exist; no signed SLA, hosted status page, staffed 24x7 rota or named second engineer yet; single maintainer |
| Synthetic SLO probes, burn-rate alerts and status-page generator | Implemented (scripts) | [`docs/operations/SLO-BURN-PLAN.md`](../operations/SLO-BURN-PLAN.md), [`docs/operations/STATUS-PAGE.md`](../operations/STATUS-PAGE.md), `scripts/slo-synthetic.mjs`, `scripts/status-page.mjs` | Not deployed by this repository; the scheduled workflow skips until `DIRGHA_SYNTHETIC_ENABLED` is set |
| Centralised SIEM or third-party log retention | Not implemented | — | Logs stay where the operator puts them |
| Post-incident review template and published incident record | Partial | [`docs/operations/INCIDENT-RESPONSE-COMMS.md`](../operations/INCIDENT-RESPONSE-COMMS.md) §11–§12 | Review template and game-day record exist; no published incident history yet |

## 7. Data protection and privacy

| Control | State | Artefact | Limit |
|---|---|---|---|
| Data-flow inventory | Implemented | [`docs/security/DATA-FLOW.md`](../security/DATA-FLOW.md) | Covers the product, not customer integrations |
| Telemetry off by default, locally controlled | Implemented | [`docs/privacy/CLI-TELEMETRY.md`](../privacy/CLI-TELEMETRY.md), [`docs/security/SECURITY-QUESTIONNAIRE.md`](../security/SECURITY-QUESTIONNAIRE.md) §2 | When enabled, the payload is described in the question pack |
| Local-first processing of source code | Implemented | loopback gateway default, [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) | A customer who points the CLI at a hosted model sends prompts to that provider |
| Tenant isolation in the Control Plane | Partial | [`docs/security/TENANCY.md`](../security/TENANCY.md) | Workspace-scoped authorization is enforced and tested; single-database tenancy, no per-tenant isolation proof or per-tenant keys |
| Data-retention automation | Implemented (partial coverage) | `packages/control-plane/src/retention/service.ts`, [`packages/control-plane/README.md`](../../packages/control-plane/README.md) "Persisted rate limits and automatic retention" | Sweeps expired approvals, rotated audit exports, closed rate-limit windows, elapsed lockouts, dead sessions/invites/share tokens, expired single-use rows, terminal operational rows, terminal contact submissions, billing webhook dedupe rows, the event replay stream and the cost ledger. Deliberately does not cover traces, evidence bundles, scans, run records, audit chains, billing orders, pilot records, users or policies; no legal hold or operator preview |
| Data-processing agreement | Implemented | [dirgha.ai/dpa](https://dirgha.ai/dpa) | Drafted and reviewed by the project owner, not by counsel |

## 8. Supply chain

| Control | State | Artefact | Limit |
|---|---|---|---|
| Dependency provenance recorded per release | Implemented | SBOM assets, `docs/release/PROVENANCE.md` | Provenance of the dependency set, not of upstream maintainers |
| OpenSSF Scorecard | Implemented (configuration) | [`.github/workflows/scorecard.yml`](../../.github/workflows/scorecard.yml) | Results publish only from the default branch; scores move weekly without a release |
| Security-insights profile | Implemented | [`SECURITY-INSIGHTS.yml`](../../SECURITY-INSIGHTS.yml) | Machine-readable description of the above, not independent evidence |
| SLSA Build Level 3 hardening | Not implemented | — | Requires an isolated, non-falsifiable build platform |

## 9. AI-specific controls

| Control | State | Artefact | Limit |
|---|---|---|---|
| Runtime policy evaluated outside the model before execution | Implemented | `crates/lokahi-gate`, `docs/safety.md` | Pattern-based first pass with a known miss rate; off by default in the developer profile |
| Signed, single-use approval for critical actions | Implemented | `packages/control-plane/src/approvals/` | Single approver by default; optional m-of-n quorum on the control-plane approval queue (`quorum.ts`); the native Rust S2 path is single-approver |
| Deterministic symbolic remediation, no generative rewrites | Implemented | `crates/arniko-audit`, [`SECURITY.md`](../../SECURITY.md) §3 | Applies to the AST rewriter only |
| Generative-AI provenance disclosure | Implemented | [`SECURITY.md`](../../SECURITY.md) §3 | Commit-trailer based; not enforced by a hook on every commit |
| Model-output evaluation corpus | Partial | `datasets/eval/` (security-plane, governed-workflows, gateway-injection, memory-poisoning, redteam-gate, regression-smoke), `scripts/run-eval-ci.mjs`, [`docs/validation/evidence/eval-gate.json`](../validation/evidence/eval-gate.json) | Committed suites run deterministic fixture-executor cases, not recorded model outputs; there is no held-out corpus of model-generated attacks |
| Content-provenance marking of model output | Not implemented | — | — |

## 10. Availability and recovery

| Control | State | Artefact | Limit |
|---|---|---|---|
| Backup and restore drill | Implemented | [`docs/operations/BACKUP-RESTORE-DRILL.md`](../operations/BACKUP-RESTORE-DRILL.md), `npm run backup:drill` | Drilled against the reference deployment, not every operator's |
| Documented recovery objective | Measured (single host) | [`docs/operations/RTO-RPO-DRILL.md`](../operations/RTO-RPO-DRILL.md), [`docs/operations/BACKUP-RESTORE-DRILL.md`](../operations/BACKUP-RESTORE-DRILL.md) | RPO = backup interval (up to 24 h); single-host kill/restore drill measured a median 1,166 ms RTO on a 203.7 MB database (5 runs, 2026-12-30); same-host measurement, not a production RTO and no contractual SLA exists |
| Multi-region failover | Not implemented | — | Single-region reference deployment |
| Availability SLO in a contract | Not implemented | — | The SLO endpoint reports; nothing is promised contractually |

## What this report does not establish

- It is not evidence that a control operates in *your* deployment. Self-hosted installs inherit
  the code and the defaults, not the operator's procedures.
- It does not replace a SOC 2 report, an ISO/IEC 27001 certificate, a penetration test or a CSA
  STAR entry. None of those exist. Where an artefact here overlaps an audit criterion, it is
  input to an audit, not a substitute for one.
- It contains no third-party opinion. Every row was written by the people who wrote the code,
  which is exactly the bias an assessor exists to correct.

## Related documents

- [`docs/trust/SLSA-BUILD-L2.md`](SLSA-BUILD-L2.md) — the build-provenance declaration.
- [`docs/trust/CSA-STAR-L1.md`](CSA-STAR-L1.md) — drafted Level 1 self-assessment, unsubmitted.
- [`docs/trust/CSA-STAR-FOR-AI-L1.md`](CSA-STAR-FOR-AI-L1.md) — drafted AI controls assessment,
  unsubmitted.
- [`docs/security/SECURITY-QUESTIONNAIRE.md`](../security/SECURITY-QUESTIONNAIRE.md) — the long
  form of the answers above.
