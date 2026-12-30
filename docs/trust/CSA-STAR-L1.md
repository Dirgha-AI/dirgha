# CSA STAR Level 1 self-assessment — draft application

<!-- evidence: scripts/__tests__/trust-artifacts.test.mjs -->

**Release pointer:** `CHANGELOG.md` 2.2.10 (2026-12-30).

> **Draft. Not submitted. Not a certification.** A CSA STAR entry exists only after the Cloud
> Security Alliance accepts and publishes the submission, and the public entry — not this file —
> is the evidence. Nothing here may be described as “CSA STAR certified” or “STAR Level 1” in a
> deck, a page or a sales reply until that publication exists. Drafted 2026-12-23; re-verified against the
> repository at its default branch on 2026-12-26.

## Why this is a Level 1 candidate and not more

STAR Level 1 is a self-assessment against the Cloud Controls Matrix, answered by the provider and
accompanied by the Consensus Assessments Initiative Questionnaire. Level 2 requires a third-party
audit against the same matrix; Level 3 adds continuous monitoring. Dirgha has no auditor and no
third-party assessment, so only Level 1 is open to it, and only as a self-assessment that says so
on its face.

Two structural facts shape every answer below:

1. **Most of the product is customer-run.** The CLI, gateway, policy engine and scanner run on the
   customer's machines. For a self-hosted deployment there is no Dirgha cloud service in the data
   path, so several CCM criteria have no Dirgha-side control to describe.
2. **The hosted surfaces are small.** Where a hosted Console and billing are contracted
   separately, they are the only places Dirgha processes customer data as a processor; the
   public repository ships server code, not a running hosted service
   ([`docs/privacy/DATA-RESIDENCY.md`](../privacy/DATA-RESIDENCY.md)), and any hosted
   deployment is single-region rather than a multi-region platform.

## Domain positions

Positions use the questionnaire's own vocabulary: **Yes** (implemented and observable in the
repository), **Partial** (implemented with a named limitation), **Not applicable** (the criterion
does not attach to our service model), **No** (not implemented; no claim made).

| CCM domain | Position | What a reviewer should read first |
|---|---|---|
| Audit and assurance (A&A) | Partial | No independent audit exists. The self-evaluation and the SOC 2 gap reading are the artefacts; see [`SELF-EVALUATION.md`](SELF-EVALUATION.md). |
| Application and interface security (AIS) | Partial | Loopback-only gateway by default, per-tool-call policy evaluation (signed policy manifests in the enterprise profile), schema validation on the Control Plane API. No WAF or edge abuse control. |
| Business continuity and resilience (BCR) | Partial | Backup and restore drill is scripted and re-run; no multi-region failover and no contractual SLA. |
| Change control and configuration (CCC) | Yes | Changes land through pull requests with test, lint and type gates (branch protection requires the core checks); the tag must match the published version before the package is published. |
| Cryptography, encryption and key management (CEK) | Partial | Ed25519 signatures, hash-chained logs, AES-256-GCM sealed values. Key custody is the operator's; no HSM or managed KMS. |
| Datacenter security (DCS) | Not applicable | Dirgha operates no datacenter. The hosted surfaces sit on a hosting provider's infrastructure; a self-hosted deployment is entirely inside the customer's. |
| Data security and privacy lifecycle (DSP) | Partial | Data-flow inventory, telemetry off by default, published DPA and privacy policy. A scheduled retention sweep covers expired and terminal operational rows; traces, evidence bundles, scans, run records and audit chains are deliberately excluded and remain the deployment's backup policy. |
| Governance and risk (GRC) | Partial | Risk is tracked in the public repository and the advisory register. There is no internal audit function and no board-level risk committee. |
| Human resources (HRS) | No | A small team; no documented screening or awareness programme. Nothing is claimed. |
| Identity and access management (IAM) | Partial | OIDC and SAML 2.0 SSO (SAML SP-initiated only), inbound SCIM provisioning, four roles, optional TOTP, lockouts, step-up re-authentication and WebAuthn step-up. No passkey sign-in, no enforced MFA per organisation. |
| Interoperability and portability (IPY) | Yes | Data export and on-prem deployment are first-class; the licence is open source and the formats are documented. |
| Infrastructure and virtualization (IVS) | Partial | Sandboxed command runs (bubblewrap on Linux, Seatbelt on macOS, container tier with network disabled and read-only mounts). No VM or microVM tier for hostile multi-tenancy. |
| Logging and monitoring (LOG) | Partial | Structured local logs, an operator SLO endpoint and signed receipt chains. No central SIEM and no hosted correlation. |
| Security incident management, e-discovery and cloud forensics (SEF) | Partial | Private disclosure channel with response targets and a published advisory register. No 24×7 on-call contract and no post-incident report template yet. |
| Supply chain management, transparency and accountability (STA) | Yes | SBOMs signed on every release, a signed checksum manifest on every release, build provenance on the package, OpenSSF Scorecard in CI, SECURITY-INSIGHTS profile. |
| Threat and vulnerability management (TVM) | Partial | Advisory register with reachability analysis, lock-file-only installs, bot cooldowns. No continuous fuzzing and no penetration test. |
| Universal endpoint management (UEM) | Not applicable | No managed endpoints are issued; developer machines are the customer's or the maintainer's own. |

## Questions this draft cannot answer yet

These are the CAIQ rows where an honest answer is currently “no”, and each one is a decision for
the project owner rather than a documentation gap:

- Retention coverage: the scheduled sweep covers expired and terminal operational rows only;
  traces, evidence bundles, scans, run records, audit chains, billing orders and pilot records
  are not covered, and there is no legal hold or operator preview.
- Independent assurance: every “audit” row is answered by a self-assessment.
- Personnel controls: screening, training and segregation of duties are not documented because
  there is no personnel function to document.
- Regional failover and a contractual availability commitment (not implemented).

## Submission checklist (for the owner, not for the repository)

1. Confirm the legal entity and the scope to be assessed — hosted Console and billing only, or the
   self-hosted product as well.
2. Read every **Partial** row above and either narrow the scope or schedule the work; nothing in
   this file should be submitted with a row the owner would not defend in a customer call.
3. Submit through the CSA STAR registry and record the submission date and the entry URL in
   `docs/trust/` when it is published.
4. Only then may a page or a deck describe a STAR entry, and it must link to the published entry.
