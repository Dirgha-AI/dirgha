# Trace-Safety G12 — CRA vulnerability intake, support period and Art. 14 report workflow

<!-- evidence: src/evidence/__tests__/vulnerability.test.ts -->

G12 adds the Cyber Resilience Act (Regulation (EU) 2024/2847) vulnerability
report intake record, the product support-period commitment, an escaped
security advisory record and CRA Art. 14 report pack drafts. It builds on the
G1 release dossier (`docs/evidence-release-dossier.md`), the G3 deployment
and anchor receipts (`docs/evidence-trace-safety-g3.md`) and the G4 incident
deadline engine and report-pack pattern (`docs/evidence-trace-safety-g4.md`)
without changing those envelopes.

A valid signature proves integrity and key possession only. It does not prove
legal conformance, certification, factual truth, that a classification is
legally correct, or that any notification was filed or advisory published.
`legal_conformance` is always `NOT_ASSESSED`, `externalFiling` is always
`false`, and `trustedTime` is always `false`. The product never contacts an
authority, files a report or publishes an advisory.

## Schemas

| Schema | Purpose |
|---|---|
| `evidence.support-period/1` | Signed product support commitment: product, support start/end, update channel, end-of-support notice, owner. |
| `evidence.vulnerability-report/1` | Signed vulnerability report intake bound to the G1 release dossier, with reporter channel, affected version range, severity, exploitation status, owner, acknowledgment, timestamps, remediation, customer evidence refs, evidence refs, unknowns and a support-period snapshot. |
| `evidence.security-advisory/1` | Signed escaped text/HTML advisory with affected versions, fixed version, workaround, severity, exploitation status, publication state and an optional justified not-affected statement. |
| `evidence.cra-report-pack/1` | Signed CRA Art. 14 report pack draft for one stage (`early_warning`, `notification_72h` or `final`), always `status: "DRAFT"` and `externalFiling: false`. |
| `evidence.vulnerability-verification/1` | Offline verification report with `verified`, `complete`, support evaluation, CRA deadlines, deadline warnings, advisory summary, checks and limitations. |

Every envelope is Ed25519-signed over the RFC 8785 canonical JSON of every
member except `signature` and verified offline against an out-of-band
`evidence.trust-store/1` trust store with key validity at the caller-supplied
verification time (or a supplied historical key-validity resolver).

## Support-period commitment (`evidence.support-period/1`)

| Field | Content |
|---|---|
| `supportPeriodId`, `createdAt` | Commitment identity and creation time. |
| `product` | `{ name, version? }` — the product the commitment covers. |
| `supportStart`, `supportEnd` | RFC 3339 support window; `supportEnd` must be after `supportStart`. |
| `updateChannel` | `{ name, url?, instructions? }` — where security updates are delivered. |
| `endOfSupportNotice` | `{ issuedAt, summary, url? }` — the end-of-support notice and when it was issued (`null` if not yet issued). |
| `owner` | `{ identity, role?, keyId? }` — the accountable support owner. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null` for an unsigned draft. |

`evaluateSupportPeriod(period, at)` returns `status`, `flagged`, `inSupport`,
`supportStart`, `supportEnd`, `fiveYearBaselineEnd`, `meetsFiveYearBaseline`,
`warnings` and `notes`:

- `at < supportStart` → `NOT_YET_IN_SUPPORT` (flagged);
- `supportStart <= at <= supportEnd` → `IN_SUPPORT` (not flagged; the end is
  inclusive);
- `at > supportEnd` → `OUT_OF_SUPPORT` (flagged).

A report outside the support period is flagged, never silently accepted:
`createVulnerabilityReport` snapshots the evaluation at
`awarenessAt ?? reportedAt` into `report.support` (`supportPeriodId`,
`supportEnd`, `status`, `flagged`). Without a support period the snapshot is
`UNKNOWN` and flagged. The verifier recomputes the evaluation from the signed
support period and fails `support.binding` if the snapshot differs; a flagged
status is a warning (`support.flagged`), not an integrity failure.

CRA Art. 13(8) requires the support period to be at least five years, unless
the product is expected to be in use for less than five years, in which case
the support period corresponds to the expected use time; the manufacturer
determines it so that it reflects the expected use and records the information
taken into account in the technical documentation (Annex VII). A support
period shorter than `supportStart + 60 months` produces the
`support.five_year_baseline` warning (the shorter expected-use exception
requires a documented rationale). Art. 13(9) requires each security update
made available during the support period to remain available for at least
10 years after issuance or the remainder of the support period, whichever is
longer; Art. 13(13) keeps the technical documentation and EU declaration of
conformity for at least 10 years after placing on the market or the support
period, whichever is longer. The evaluation notes cite these rules; the record
does not claim compliance.

## Vulnerability report intake (`evidence.vulnerability-report/1`)

| Field | Content |
|---|---|
| `reportId`, `createdAt`, `title`, `summary` | Report identity and description. |
| `product` | `{ name, version }` — affected product and version. |
| `release` | `{ releaseId, releaseDigest }` binding the report to an exact `evidence.release/1` dossier digest. |
| `affectedVersionRange` | Affected version range expression (for example `>=2.0.0 <2.2.9`). |
| `severity` | `LOW`, `MEDIUM`, `HIGH` or `CRITICAL`. |
| `exploitation` | `ACTIVELY_EXPLOITED`, `PROOF_OF_CONCEPT` or `NONE_KNOWN`. |
| `track` | `VULNERABILITY` (Art. 14(1)–(2)) or `INCIDENT` (severe incident, Art. 14(3)–(4)). |
| `reporter` | `{ channel, name, contact, reference }`; `channel` is one of `email`, `web_form`, `coordinated_disclosure`, `customer_support`, `security_researcher`, `internal`, `other`. |
| `owner` | `{ identity, role?, keyId? }` — the responsible PSIRT/security owner. |
| `reportedAt`, `awarenessAt` | When the report was received and when the manufacturer became aware (nullable). |
| `acknowledgment` | `{ acknowledgedAt, acknowledgedBy, note }` — recorded once by `acknowledgeVulnerabilityReport`; `acknowledgedBy` is required when `acknowledgedAt` is set. |
| `remediation` | `{ fixedVersion, remedyAvailableAt, workaround, description }` — the corrective or mitigating measure and when it became available (the Art. 14(2)(c) anchor). `remedyAvailableAt` requires at least one of fixed version, workaround or description. |
| `customerEvidenceRefs`, `customerImpact` | Customer/reporter evidence refs (ids that must resolve to `evidenceRefs`) and the customer impact description. |
| `memberStates` | Member States where the product was made available (Art. 14(2)(a)/(4)(a)). |
| `notifications` | Manually recorded CRA notification facts `{ id, stage, submittedAt, recipient?, channel?, receiptRef?, receiptDigest?, note? }`; `stage` is `early_warning`, `notification_72h` or `final`. The product never submits. |
| `evidenceRefs` | Unique `{ id, kind, digest, ref?, description? }` refs; kinds include the G4 kinds plus `customer-report`, `advisory`, `fix-commit`, `test-report` and `support-period`. `ref` must be a safe relative path. |
| `unknowns` | Explicit `{ field, reason, owner?, dueAt? }[]`; preserved in every report pack and matched by field id or report path. |
| `support` | Support-period snapshot `{ supportPeriodId, supportEnd, status, flagged }`. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null` for an unsigned draft. |

Lifecycle helpers return a new unsigned record:

- `createVulnerabilityReport(input)` — intake with normalized defaults and the
  support snapshot (an input `supportPeriod` is evaluated, not stored whole).
- `acknowledgeVulnerabilityReport(report, { acknowledgedAt, acknowledgedBy, note? })`
  — records acknowledgment once; `acknowledgedAt` must not precede
  `reportedAt` or `awarenessAt`.
- `recordVulnerabilityRemediation(report, { fixedVersion?, remedyAvailableAt?, workaround?, description? })`
  — records the corrective or mitigating measure; `remedyAvailableAt` must not
  precede `reportedAt`.
- `recordVulnerabilityNotification(report, record)` — appends a manually
  filed notification fact; `submittedAt` must not precede `reportedAt` or
  `awarenessAt`, `notification_72h` must not precede the early warning, and
  the final report on the `INCIDENT` track must not precede the 72h
  notification.

## CRA Art. 14 reporting workflow

`computeVulnerabilityDeadlines(report, { now? })` reuses the G4 deadline
engine (`computeIncidentDeadlines`): the report is projected onto an
`evidence.incident/1` CRA classification and the CRA clocks are returned with
their exact citations.

| Stage | Trigger and anchor | Clock | Citation |
|---|---|---|---|
| `CRA:early_warning` | Awareness of an actively exploited vulnerability (Art. 14(2)) or a severe incident (Art. 14(4)) | Without undue delay and in any event within **24 hours** of becoming aware | CRA Art. 14(2)(a), Art. 14(4)(a) |
| `CRA:notification_72h` | Awareness | Without undue delay and in any event within **72 hours** of becoming aware | CRA Art. 14(2)(b), Art. 14(4)(b) |
| `CRA:final` (vulnerability) | Availability of a corrective or mitigating measure (`remediation.remedyAvailableAt`) | No later than **14 days** after the measure is available | CRA Art. 14(2)(c) |
| `CRA:final` (severe incident) | Submission of the 72h incident notification | Within **one month** after the submission of the incident notification | CRA Art. 14(4)(c) |

Trigger rules:

- `track: "VULNERABILITY"` — the Art. 14(2) clocks apply only when
  `exploitation === "ACTIVELY_EXPLOITED"`. For `PROOF_OF_CONCEPT` or
  `NONE_KNOWN`, every CRA clock is `NOT_APPLICABLE` with a note; the report is
  still recorded and the advisory workflow remains available.
- `track: "INCIDENT"` — the Art. 14(4) severe-incident clocks apply. Under
  Art. 14(5) an incident is severe where it negatively affects or is capable
  of negatively affecting the ability of the product to protect the
  availability, authenticity, integrity or confidentiality of sensitive or
  important data or functions, or has led or is capable of leading to the
  introduction or execution of malicious code. The classification decision
  remains the accountable owner's.
- Missing `awarenessAt` leaves the 24h/72h clocks `UNKNOWN` (`dueAt: null`);
  missing `remedyAvailableAt` leaves the vulnerability final clock `UNKNOWN`;
  the severe-incident final clock is `AWAITING_TRIGGER` until the 72h
  notification is recorded.

Statuses are the G4 statuses: `NOT_APPLICABLE`, `UNKNOWN`, `AWAITING_TRIGGER`,
`PENDING`, `DUE`, `OVERDUE`, `MET` (submitted at or before the due time) and
`LATE` (submitted after it). Verification reports `deadlineWarnings` for
`DUE`, `OVERDUE` and `LATE` clocks; a deadline warning is a fact, not an
integrity failure.

Context from the regulation (not automated by this layer): Art. 14(1) and
Art. 14(3) require notification simultaneously to the CSIRT designated as
coordinator and to ENISA via the single reporting platform established under
Art. 16; Art. 14(6) allows the CSIRT to request an intermediate report;
Art. 14(7) routes the notification through the CSIRT of the Member State of
the manufacturer's main establishment; Art. 14(8) requires the manufacturer
to inform impacted users (and where appropriate all users) of the
vulnerability or incident and of risk mitigation and corrective measures,
where appropriate in a structured, machine-readable format. Article 14
applies from 11 September 2026 (Art. 71(2)). The accountable owner files
manually; the product records the fact and receipt reference only.

## Security advisory (`evidence.security-advisory/1`)

`buildSecurityAdvisory(report, options?)` derives an unsigned advisory from a
vulnerability report:

| Field | Content |
|---|---|
| `advisoryId`, `reportId`, `createdAt`, `title` | Advisory identity, linked report and title. |
| `product`, `release` | Copied from the report. |
| `status` | `AFFECTED` (default) or `NOT_AFFECTED`. |
| `affectedVersions` | Non-empty string array; defaults to `[report.affectedVersionRange]`. |
| `fixedVersion`, `workaround` | Default to `report.remediation.fixedVersion` / `workaround`. `fixedVersion` must match the report for verification (`advisory.fixed_version`); `workaround` is advisory-specific. |
| `severity`, `exploitation` | Default to the report values; must match the report for verification (`advisory.severity`, `advisory.exploitation`). |
| `publicationState`, `publishedAt` | `DRAFT` by default with `publishedAt: null`; `PUBLISHED` requires an explicit `publishedAt` at or after `createdAt`. |
| `notAffected` | `{ statement, evidenceRefs }` or `null`. |
| `advisoryText`, `advisoryHtml` | Escaped renderings recomputed by the verifier. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null`. |

**Not-affected statements are never auto-generated.** The only way to obtain
`status: "NOT_AFFECTED"` is to pass `notAffected: { statement, evidenceRefs }`
with a non-empty statement and at least one evidence ref that resolves to the
report's `evidenceRefs`; missing or unresolved evidence throws
`ReleaseInputError`. `parseSecurityAdvisory` rejects a `NOT_AFFECTED`
advisory without `notAffected` and an `AFFECTED` advisory with one. The
verifier checks `advisory.not_affected` against the report evidence refs and
fails unresolved evidence. Missing data never becomes a not-affected claim.

**Advisory values must match the report.** The verifier compares the advisory
`severity`, `exploitation` and `fixedVersion` with the report and fails
`advisory.severity`, `advisory.exploitation` or `advisory.fixed_version` when
they differ, naming the override in the check detail (for example `advisory
severity LOW overrides report severity HIGH`). An advisory that needs a
different assessment requires the report to be updated first; `advisoryId`,
`title`, `affectedVersions` and `workaround` remain advisory-specific.

**Escaping.** `escapeAdvisoryText` (the G4 `escapeIncidentReportText` helper)
escapes `& < > " '` and all C0/DEL control characters, including newlines as
`\u000a`. Every dynamic value in `advisoryText` and `advisoryHtml` is escaped;
there are no dynamic HTML attributes. The verifier recomputes both renderings
and fails `advisory.rendering` on mismatch.

## CRA report pack drafts (`evidence.cra-report-pack/1`)

`buildCraReportPack(report, { stage, generatedAt?, now? })` derives one
stage's fields from the report. The pack is always `status: "DRAFT"`,
`externalFiling: false` and `legal_conformance: "NOT_ASSESSED"`.
`signCraReportPack` signs it.

| Stage | Fields |
|---|---|
| Common (`1.1`–`1.16`) | Report reference, product name/version, release id and dossier digest, affected version range, severity, exploitation status, track, reporter channel, owner, reported at, awareness at, evidence refs, support status, support period end. |
| `early_warning` (`2.1`–`2.4`) | Summary of the vulnerability (required), known workaround or mitigation, acknowledgment at, Member States where the product was made available. |
| `notification_72h` (`2.1`–`2.6`) | Summary (required), measures taken or planned (required), acknowledgment at (required), corrective or mitigating measure available at, customer impact, Member States. |
| `final` (`3.1`–`3.9`) | Description including severity and impact (required), acknowledgment at (required), corrective or mitigating measure available at (required), security update or other corrective measure (required), fixed version, workaround, **customer evidence refs (required, non-empty)**, **customer impact and affected-customer evidence (required)**, Member States. |

- **Unknowns are preserved.** `unknowns` is copied from the report; a field
  matches an unknown by its field id or report path. Any required field that
  is `null`, empty (including an empty array) or explicitly unknown is listed
  in `missingFields` and sets `complete: false`.
- **Missing customer evidence blocks the final report.** An empty
  `customerEvidenceRefs`, a missing `customerImpact` or an explicit unknown on
  `3.7`/`3.8` leaves the final pack incomplete; the report stays open and is
  never auto-marked not affected. The early-warning and 72h drafts do not
  require customer evidence.
- **Escaped drafts.** `draftText` and `draftHtml` escape every dynamic value
  with the same helper as the advisory. The JSON pack is the machine truth;
  verification recomputes both renderings and fails if they differ.
- **Deadline snapshot.** The pack's `deadline` is computed at its
  `generatedAt` (including `status`, `remainingMs`, `warningAt` and `note`).
  The verifier recomputes the deadline at the pack's `generatedAt` and binds
  every field (`report_pack.deadline`), so a signed pack cannot claim a
  different status or remaining time than the report implies at generation
  time. The verification summary's `reportPack.deadline` is the deadline
  recomputed at the verification time, so its status reflects the current
  clock.
- **No automatic filing or disclosure.** The pack has no submit path, no
  network call and no credentials. The accountable owner files manually
  through the single reporting platform; `externalFiling` is always `false`.

## CLI

```bash
# verify a report with its support period, advisory and signed final pack
dirgha evidence vulnerability verify src/evidence/fixtures/trace-safety-g12/report.json \
  --trust-store src/evidence/fixtures/trace-safety-g12/trust-store.json \
  --support-period src/evidence/fixtures/trace-safety-g12/support-period.json \
  --advisory src/evidence/fixtures/trace-safety-g12/advisory.json \
  --report-pack src/evidence/fixtures/trace-safety-g12/report-final.json \
  --stage final --now 2026-12-27T10:00:00Z

# compute the CRA Art. 14 clocks
dirgha evidence vulnerability deadlines src/evidence/fixtures/trace-safety-g12/report.json \
  --now 2026-12-27T10:00:00Z --text

# build an unsigned escaped CRA report pack draft
dirgha evidence vulnerability report src/evidence/fixtures/trace-safety-g12/report.json \
  --stage early_warning --now 2026-12-27T10:00:00Z --text

# build an unsigned escaped advisory draft
dirgha evidence vulnerability advisory src/evidence/fixtures/trace-safety-g12/report.json \
  --advisory-id ADV-2026-001 --now 2026-12-27T10:00:00Z --text

# evaluate a support-period commitment at a time
dirgha evidence vulnerability support src/evidence/fixtures/trace-safety-g12/support-period.json \
  --at 2031-01-02T00:00:00Z --text

# build an unsigned intake record from a JSON input (optionally with supportPeriod)
dirgha evidence vulnerability intake input.json --out report.json
```

`vulnerability verify` exits `0` when `verified` and `complete` are both true,
`1` when a report was produced but verification or completeness failed, and
`2` for malformed, unsupported or missing input. `vulnerability intake`,
`support`, `deadlines`, `advisory` and `report` exit `0` on success and `2` on
invalid input. `--stage` accepts the incident stages for `incident` commands
and `early_warning`, `notification_72h`, `final` for `vulnerability report`
and `vulnerability verify`.

The committed fixture is a synthetic actively exploited vulnerability report
bound to a release dossier, a five-year support commitment, signed affected,
not-affected and published advisories, and signed early-warning, 72h and final
report packs. Negative artifacts under `artifacts/` cover tampered, unsigned,
expired-key, unknown-key, future, bad-order, out-of-support and
missing-customer-evidence reports; tampered support periods; tampered and
unresolved not-affected advisories; and tampered, unsigned, wrong-report,
external-filing and missing-customer-evidence packs. Fixture keys are
deterministic test-only seeds; the trust store contains public keys only.

## Verification semantics

`verifyVulnerabilityCase(report, trustStore, options?)` returns
`evidence.vulnerability-verification/1`:

- `verified` is true when every integrity check passes: report signature under
  a trusted key valid at the verification time (or at the signature's signing
  time when `keyValidityAt` is supplied), optional support-period, advisory
  and report-pack signatures, record timestamps not in the future beyond the
  skew allowance, report ordering (`report.order`), support product match and
  snapshot binding (`support.product`, `support.binding`), customer evidence
  ref resolution (`evidence.customer_refs`), advisory binding, severity,
  exploitation and fixed-version consistency, not-affected evidence and
  escaped rendering (`advisory.binding`, `advisory.severity`,
  `advisory.exploitation`, `advisory.fixed_version`, `advisory.not_affected`,
  `advisory.rendering`, `advisory.publication`), and (when a report pack is
  supplied) its report binding, field derivation, unknown preservation,
  completeness consistency, escaped draft text/HTML and full deadline binding
  against the deadline recomputed at the pack's `generatedAt`
  (`report_pack.deadline`).
- `complete` is true only when `verified` is true and the CRA report pack for
  the requested stage has no missing or explicitly unknown required fields.
- `supportFlagged` is true when the report is outside the support period (or
  the support period record was not supplied and the report snapshot is
  flagged); the flag is a warning, not a verification failure.
- `reportPack.deadline` in the verification summary is the deadline recomputed
  at the verification time, not the deadline recorded in the supplied pack.
- `legal_conformance` is always `NOT_ASSESSED`; `externalFiling` and
  `trustedTime` are always `false`.

## Boundaries

- No legal conformance, certification, filing or public-disclosure claim;
  classification, filing and publication decisions remain the accountable
  owner's.
- No automatic filing to any authority and no network calls.
- No trusted time: verification time is caller-supplied or the local clock.
- No authority/role lifecycle in this layer (G2 is separate); a valid
  signature proves integrity and key possession only.
- No secrets, competitor names or retracted figures.
