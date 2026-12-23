# CSA STAR Level 1 self-assessment — draft application

<!-- evidence: scripts/__tests__/trust-artifacts.test.mjs -->

> **Draft. Not submitted. Not a certification.** A CSA STAR entry exists only after the Cloud
> Security Alliance accepts and publishes the submission, and the public entry — not this file —
> is the evidence. Nothing here may be described as “CSA STAR certified” or “STAR Level 1” in a
> deck, a page or a sales reply until that publication exists. Drafted 2026-12-23 from the
> repository at its default branch.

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
2. **The hosted surfaces are small.** The hosted Console and billing are the only places Dirgha
   processes customer data as a processor, and they are backed by a single-region reference
   deployment rather than a multi-region platform.

## Domain positions

Positions use the questionnaire's own vocabulary: **Yes** (implemented and observable in the
repository), **Partial** (implemented with a named limitation), **Not applicable** (the criterion
does not attach to our service model), **No** (not implemented; no claim made).

| CCM domain | Position | What a reviewer should read first |
|---|---|---|
| Audit and assurance (A&A) | Partial | No independent audit exists. The self-evaluation and the SOC 2 gap reading are the artefacts; see [`SELF-EVALUATION.md`](SELF-EVALUATION.md). |
| Application and interface security (AIS) | Partial | Loopback-only gateway, signed policy manifests per tool call, schema validation on the Control Plane API. No WAF or edge abuse control. |
| Business continuity and resilience (BCR) | Partial | Backup and restore drill is scripted and re-run; no multi-region failover and no contractual SLA. |
| Change control and configuration (CCC) | Yes | Every change lands through a pull request with test, lint and type gates; the tag must match the published version before a release is built. |
| Cryptography, encryption and key management (CEK) | Partial | Ed25519 signatures, hash-chained logs, AES-256-GCM sealed values. Key custody is the operator's; no HSM or managed KMS. |
| Datacenter security (DCS) | Not applicable | Dirgha operates no datacenter. The hosted surfaces sit on a hosting provider's infrastructure; a self-hosted deployment is entirely inside the customer's. |
| Data security and privacy lifecycle (DSP) | Partial | Data-flow inventory, telemetry off by default, published DPA and privacy policy. Retention is documented, not enforced by a scheduled job. |
| Governance and risk (GRC) | Partial | Risk is tracked in the public repository and the advisory register. There is no internal audit function and no board-level risk committee. |
| Human resources (HRS) | No | A small team; no documented screening or awareness programme. Nothing is claimed. |
| Identity and access management (IAM) | Partial | OIDC SSO, four roles, optional TOTP, lockouts and step-up re-authentication. No SAML, no WebAuthn, no enforced MFA per organisation. |
| Interoperability and portability (IPY) | Yes | Data export and on-prem deployment are first-class; the licence is open source and the formats are documented. |
| Infrastructure and virtualization (IVS) | Partial | Container isolation for verification runs with network disabled and read-only mounts. No VM or microVM tier for hostile multi-tenancy. |
| Logging and monitoring (LOG) | Partial | Structured local logs, an operator SLO endpoint and signed receipt chains. No central SIEM and no hosted correlation. |
| Security incident management, e-discovery and cloud forensics (SEF) | Partial | Private disclosure channel with response targets and a published advisory register. No 24×7 on-call contract and no post-incident report template yet. |
| Supply chain management, transparency and accountability (STA) | Yes | SBOMs and checksums signed per release, build provenance on the package, OpenSSF Scorecard in CI, SECURITY-INSIGHTS profile. |
| Threat and vulnerability management (TVM) | Partial | Advisory register with reachability analysis, lock-file-only installs, bot cooldowns. No continuous fuzzing and no penetration test. |
| Universal endpoint management (UEM) | Not applicable | No managed endpoints are issued; developer machines are the customer's or the maintainer's own. |

## Questions this draft cannot answer yet

These are the CAIQ rows where an honest answer is currently “no”, and each one is a decision for
the project owner rather than a documentation gap:

- Retention enforcement: a scheduled job that deletes records past their stated window does not
  exist.
- Independent assurance: every “audit” row is answered by a self-assessment.
- Personnel controls: screening, training and segregation of duties are not documented because
  there is no personnel function to document.
- Regional failover and a contractual availability commitment.

## Submission checklist (for the owner, not for the repository)

1. Confirm the legal entity and the scope to be assessed — hosted Console and billing only, or the
   self-hosted product as well.
2. Read every **Partial** row above and either narrow the scope or schedule the work; nothing in
   this file should be submitted with a row the owner would not defend in a customer call.
3. Submit through the CSA STAR registry and record the submission date and the entry URL in
   `docs/trust/` when it is published.
4. Only then may a page or a deck describe a STAR entry, and it must link to the published entry.
