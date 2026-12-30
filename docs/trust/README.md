# Trust centre — index for reviewers

<!-- evidence: scripts/__tests__/release-truth.test.mjs -->

**Release pointer:** `CHANGELOG.md` 2.2.10 (2026-12-30).

This page is the entry point for a security reviewer. Every document below is
part of the public repository at the release named above; nothing here is a
certification, an audit opinion or a legal commitment, and the pack states
plainly what is not implemented.

## Start here

| Question | Document |
|---|---|
| What is the security model, boundary by boundary? | [`docs/security/OVERVIEW.md`](../security/OVERVIEW.md) |
| 25 buyer questions with evidence paths and status | [`docs/security/QUESTIONNAIRE.md`](../security/QUESTIONNAIRE.md) |
| 13-section security review answer pack | [`docs/security/SECURITY-QUESTIONNAIRE.md`](../security/SECURITY-QUESTIONNAIRE.md) |
| What is not covered by the pilot scope? | [`docs/KNOWN-LIMITS.md`](../KNOWN-LIMITS.md) |
| What leaves the host, and when is data deleted? | [`docs/security/DATA-FLOW.md`](../security/DATA-FLOW.md) |

## Assurance and self-assessment

| Document | Status |
|---|---|
| [`docs/trust/SELF-EVALUATION.md`](SELF-EVALUATION.md) | Self-assessment, not an audit or certification |
| [`docs/trust/SLSA-BUILD-L2.md`](SLSA-BUILD-L2.md) | SLSA Build Level 2 declared for the release workflow; Level 3 not claimed |
| [`docs/trust/CSA-STAR-L1.md`](CSA-STAR-L1.md) | Draft; not submitted; not a certification |
| [`docs/trust/CSA-STAR-FOR-AI-L1.md`](CSA-STAR-FOR-AI-L1.md) | Draft; not submitted; not a certification |
| [`docs/security/SOC2-GAP.md`](../security/SOC2-GAP.md) | Gap reading against the five SOC 2 Trust Services Categories; not an audit |

SOC 2 Type I/II, ISO 27001 and an independent penetration test are scheduled
post-pilot milestones, not obtained. No certification is claimed.

## Identity, tenancy and data protection

| Topic | Document |
|---|---|
| SSO, SCIM, MFA, step-up and lockout | [`docs/security/OVERVIEW.md`](../security/OVERVIEW.md) §2; [`docs/security/SAML-SSO.md`](../security/SAML-SSO.md) |
| Tenancy and isolation limits | [`docs/security/TENANCY.md`](../security/TENANCY.md) |
| Data residency and sub-processors | [`docs/privacy/DATA-RESIDENCY.md`](../privacy/DATA-RESIDENCY.md) |
| CLI telemetry (off by default; audit sync opt-in) | [`docs/privacy/CLI-TELEMETRY.md`](../privacy/CLI-TELEMETRY.md) |
| Privacy and diagnostics | [`docs/privacy/PRIVACY_AND_DIAGNOSTICS.md`](../privacy/PRIVACY_AND_DIAGNOSTICS.md) |

## Vulnerability disclosure and support

| Topic | Document |
|---|---|
| Reporting route and response targets (48 h acknowledgement, 14-day status update) | [`docs/security/DISCLOSURE.md`](../security/DISCLOSURE.md); [`SECURITY.md`](../../SECURITY.md) |
| Support and known advisories | [`SUPPORT.md`](../../SUPPORT.md); [`SECURITY.md`](../../SECURITY.md) §4 |
| Operator SLO and observability | [`docs/operations/SLO.md`](../operations/SLO.md) |
| Backup and restore drill | [`docs/operations/BACKUP-RESTORE-DRILL.md`](../operations/BACKUP-RESTORE-DRILL.md) |

## Supply chain, releases and offline verification

| Topic | Document |
|---|---|
| Release train, compatibility matrix and module versions | [`docs/RELEASES.md`](../RELEASES.md); [`docs/compatibility/README.md`](../compatibility/README.md); [`docs/MODULES.md`](../MODULES.md) |
| Supply-chain baseline and open advisories | [`docs/SUPPLY-CHAIN.md`](../SUPPLY-CHAIN.md); [`SECURITY.md`](../../SECURITY.md) §4 |
| Machine-readable security profile | [`SECURITY-INSIGHTS.yml`](../../SECURITY-INSIGHTS.yml) |
| Offline verification (`dirgha evidence verify`, `dirgha demo`) | [`docs/AGENT-INTEGRATION.md`](../AGENT-INTEGRATION.md) §5; [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) |

## What this pack does not claim

- No SOC 2, ISO 27001, CSA STAR or penetration-test result is held or claimed.
- No high-availability, failover or multi-region claim: the control plane is a
  single SQLite writer on one host.
- No hosted-service sub-processor list is in this repository; any separately
  contracted hosted offering must publish its own region and sub-processor
  list.
- No compliance, robot-safety, clinical-production or mainnet-payment claim is
  made.
