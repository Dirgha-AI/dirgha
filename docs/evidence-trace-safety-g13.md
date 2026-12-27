# Trace-Safety G13 — AI incident, logging and records adapter

<!-- evidence: src/evidence/__tests__/ai-incident.test.ts -->

G13 adds the AI incident record, role classification per intended purpose,
AI Act Art. 73 serious-incident deadlines and notification draft, and the
logging/records adapter with controlled retention and reissue persistence. It
builds on the G4 incident engine (`src/evidence/incident.ts`,
`docs/evidence-trace-safety-g4.md`) without changing its envelopes: the AI
Act deadline is computed by deriving an `evidence.incident/1` case and
delegating to `computeIncidentDeadlines`.

A valid signature proves integrity and key possession only. It does not prove
legal conformance, certification, factual truth, that a role or severity
classification is legally correct, or that any notification was filed.
`legal_conformance` is always `NOT_ASSESSED`, `externalFiling` is always
`false`, and `trustedTime` is always `false`. The product never contacts an
authority or files a report.

## Schemas

| Schema | Purpose |
|---|---|
| `evidence.ai-role-classification/1` | Role (provider or deployer) asserted per intended purpose, with high-risk basis, Annex III area, applicability date, rationale and named asserter. |
| `evidence.ai-incident/1` | Signed AI incident record linking the exact release digest, model version and policy version to record/time/trigger/severity/affected persons, reporter, corrective measures, deployer contact, authority-case reference, optional G4 case link and log export refs. |
| `evidence.ai-incident-draft/1` | Signed AI Act serious-incident notification draft, always `status: "DRAFT"`, `externalFiling: false`, `legal_conformance: "NOT_ASSESSED"`. |
| `evidence.ai-log-record/1` | Adapted log record preserving the lossless source record, required fields and their provenance, controlled retention and reissue link. |
| `evidence.ai-log-export/1` | Signed controlled export of log records with a hash chain, retention summary, missing-field list and reissue persistence. |
| `evidence.ai-incident-verification/1` | Offline verification report for the AI incident record and optional case link, log export and draft. |
| `evidence.ai-log-verification/1` | Offline verification report for a log export. |

Every signed envelope is Ed25519-signed over the RFC 8785 canonical JSON of
every member except `signature` and verified offline against an out-of-band
`evidence.trust-store/1` trust store with key validity at the caller-supplied
verification time (or a supplied historical key-validity resolver).

## Role classification (`evidence.ai-role-classification/1`)

`createAiRoleClassification` / `parseAiRoleClassification` /
`signAiRoleClassification` manage the role assertion. The role is asserted
**per intended purpose**, not derived from a generic agent binary: the same
`systemId`/`systemName` can be `PROVIDER` under one intended purpose and
`DEPLOYER` under another, with different `assertedBy` identities and
rationales.

| Field | Content |
|---|---|
| `systemId`, `systemName` | The AI system identity (shared across role assertions for the same binary). |
| `intendedPurpose` | The intended purpose the role is asserted for. |
| `role` | `PROVIDER` or `DEPLOYER`. |
| `highRisk`, `highRiskBasis` | `highRisk` boolean and basis `ANNEX_I`, `ANNEX_III`, `NOT_HIGH_RISK` or `UNKNOWN`. |
| `annexIIIArea` | Required for `ANNEX_III` (`biometrics`, `critical_infrastructure`, `education`, `employment`, `essential_services`, `law_enforcement`, `migration`, `justice`); rejected otherwise. |
| `applicabilityDate` | `YYYY-MM-DD`; required when `highRisk` is true (for example `2027-12-02` for an Annex III employment system), nullable otherwise. |
| `rationale`, `assertedBy`, `assertedAt` | Why the role applies, who asserted it and when. |
| `signature` | Ed25519 signature or `null` when embedded unsigned in an incident record (the incident signature still covers it). |

Validation rejects `highRisk: true` with `NOT_HIGH_RISK`/`UNKNOWN`, a missing
Annex III area or applicability date, `highRisk: false` with `ANNEX_I`/
`ANNEX_III`, an Annex III area on a non-Annex-III record, invalid calendar
dates and roles outside `PROVIDER`/`DEPLOYER`.

## AI incident record (`evidence.ai-incident/1`)

| Field | Content |
|---|---|
| `incidentId`, `createdAt`, `recordedAt`, `title`, `summary` | Incident identity, creation time, record time and description. |
| `role` | Embedded `evidence.ai-role-classification/1` asserted per intended purpose. |
| `release` | `{ releaseId, releaseDigest, deploymentId, environment, instanceId, region }` — exact deploy release binding. |
| `model` | `{ modelId, version, digest }` — exact model version. |
| `policy` | `{ policyId, version, digest }` — exact policy version. |
| `trigger` | G4 trigger shape `{ kind, source, occurredAt, detectedAt, awarenessAt, description? }`. |
| `severity`, `severityHistory` | Append-only severity decisions: `UNCLASSIFIED`, `NOT_SERIOUS`, `SERIOUS_INCIDENT`, `WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE` or `DEATH`, with rationale, `classifiedBy` and `classifiedAt`. `classifyAiIncidentSeverity` appends a decision. |
| `affectedPersons` | `{ count, categories, description, vulnerableGroups, memberStates }`; unknown values are `null`. |
| `reporter` | `{ identity, role, organization, email, phone, keyId }`. |
| `correctiveMeasures` | `{ id, type, description, owner, status, dueAt, completedAt }[]`; types `STOP`, `RECALL`, `WITHDRAWAL`, `CORRECTION`, `SAFEGUARD`, `OTHER`; statuses `PLANNED`, `IN_PROGRESS`, `DONE`, `UNKNOWN`. |
| `deployerContact` | `{ name, organization, role, email, phone }`. |
| `authorityCase` | `{ reference, authority, state, openedAt, filedAt, receiptRef, receiptDigest, note }`; states `NOT_OPENED`, `DRAFT`, `READY_TO_FILE`, `FILED_BY_OWNER`, `ACKNOWLEDGED`, `CLOSED`, `UNKNOWN`. The record only records what the accountable owner did; the product never files. |
| `caseRef` | Optional `{ incidentId, caseDigest }` linking the G4 `evidence.incident/1` case digest. |
| `logRefs` | `{ id, digest, ref?, description? }[]` linking controlled log exports. |
| `unknowns` | Explicit `{ field, reason, owner?, dueAt? }[]`; preserved and matched by field id or path. |
| `signature` | Ed25519 signature or `null`. |

Required fields for completeness: incident id, record time, trigger kind/
source/detection/awareness, severity and rationale, affected-person count and
description, reporter identity/role/organization, at least one corrective
measure, deployer contact name/organization/contact channel, release id and
digest, model id and version, policy id and version, role/intended purpose/
high-risk flag, and — for serious categories only — the authority-case
reference, authority and state. Missing or explicitly unknown required fields
are listed by `computeAiIncidentMissingFields` and make verification
`complete: false` while `verified` stays true.

## AI Act Art. 73 deadlines (G4 engine reuse)

`computeAiIncidentDeadlines(record, { now? })` derives an
`evidence.incident/1` case from the AI incident record (release, model,
environment, trigger, reporter as owner, and a `serious_incident_notification`
record when `authorityCase.filedAt` is set) and delegates to the G4
`computeIncidentDeadlines` engine. The resulting deadline is
`AI_ACT:serious_incident_notification`:

| Severity | Clock from awareness | Citation |
|---|---|---|
| `SERIOUS_INCIDENT` | **15 days** | AI Act Art. 73(2) |
| `WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE` | **2 days** | AI Act Art. 73(3) |
| `DEATH` | **10 days** (immediately after establishing or suspecting a causal relationship, and in any event not later than 10 days) | AI Act Art. 73(4) |
| `NOT_SERIOUS` | `NOT_APPLICABLE` | AI Act Art. 73 |
| `UNCLASSIFIED` | no deadline computed | — |

Statuses, warning windows and `MET`/`LATE`/`OVERDUE`/`UNKNOWN` semantics are
the G4 engine's. A missing awareness time yields `dueAt: null` and `UNKNOWN`;
a recorded `authorityCase.filedAt` is the submission time used for
`MET`/`LATE`.

## Notification draft (`evidence.ai-incident-draft/1`)

`buildAiIncidentDraft(record, { now?, generatedAt? })` derives the draft
fields from the AI incident record and the computed Art. 73 deadline. The
draft is always `status: "DRAFT"`, `externalFiling: false` and
`legal_conformance: "NOT_ASSESSED"`; `parseAiIncidentDraft` rejects any other
value. `signAiIncidentDraft` signs it.

- **Unknowns are preserved.** `unknowns` is copied from the record; a required
  field that is `null`, empty or explicitly unknown is listed in
  `missingFields` and sets `complete: false`.
- **Escaped drafts.** `draftText` and `draftHtml` escape every dynamic value
  (`& < > " '` and all C0/DEL control characters, including newlines), so a
  record string cannot forge draft lines or markup. Verification recomputes
  both renderings and fails if they differ.
- **No automatic filing.** The draft has no submit path, no network call and
  no credentials. The accountable owner files manually through the competent
  authority's channel.

## Logging/records adapter

### Source formats

| Format | Source kind | Extracted fields | Native verification |
|---|---|---|---|
| `savvy.signed-v1` | record `kind` (e.g. `action`) | `record_id`/`id`, timestamp, actor, action id/digest/outcome, model/policy/release objects, kind mapping (`action` → `action.outcome`, `decision`/`policy` → `policy.decision`, `approval` → `human.approval`, `access`, `incident`, `model` → `model.change`, `policy.change`, `system` → `system.event`, else `other`). Exact Savvy keys `{v, seq, prev, kind, payload, hash, sig}` are validated. | `NOT_PERFORMED` (G6 owns native verification) |
| `savvy.legacy-hash-chain` | record `kind` | Same extraction from `{seq, prev, kind, payload, hash}`. | `NOT_PERFORMED` |
| `dirgha.decision-receipt` | `decision` | `receiptId` (or derived id), `issuedAt`, `issuer` as actor, `policy` object, optional `model`/`release`, action id/digest and decision outcome. | `NOT_PERFORMED` |
| `model-version-record` | `model-version` | `modelId`, `version`, `digest`, `releasedAt`, `releasedBy`, optional `release`. | `NOT_PERFORMED` |
| `policy-version-record` | `policy-version` | `policyId`, `version`, `digest`, `effectiveAt`, `publishedBy`, optional `release`. | `NOT_PERFORMED` |
| `other` | record `kind` or `other` | Nothing extracted; explicit options/binding supply the fields. | `NOT_PERFORMED` |

The lossless source record is kept in `source.record` with
`source.digest = sha256(JCS(source.record))`. The adapter never promotes a
source record to verified; native verification of Savvy/Dirgha signatures is
owned by the G6 receipt bridge.

### Required fields and provenance

Required fields are `recordId`, `occurredAt`, `kind`, `model.modelId`,
`model.version`, `policy.policyId`, `policy.version`, `release.releaseId`,
`release.releaseDigest` and `actor.identity`. Each field is recorded in
`preservedFields` with its provenance in `fieldSources`:

- `source` — extracted from the source record; source values are preserved
  and take precedence over caller-supplied `recordId`/`occurredAt`/`kind`
  overrides;
- `override` — supplied explicitly by the caller (or the adapter's default
  `recordId`/`kind`) for a field the source record does not supply;
- `binding` — filled from the explicit binding (for example the incident's
  exact model/policy/release versions) when neither the source nor an
  override supplies the field;
- `missing` — absent; listed in `missingFields`.

Verification re-extracts the source fields and checks that `preservedFields`,
`fieldSources` and `missingFields` are consistent with the source record and
the structured bindings.

### Controlled retention

`retention` is `{ policy, minimumMonths, retainUntil, legalHold, basis }`.
`ART_19_PROVIDER` (AI Act Art. 19(1)) and `ART_26_DEPLOYER` (Art. 26(6))
require `minimumMonths >= 6`; `adaptAiLogRecord` rejects shorter retention and
a `retainUntil` earlier than `occurredAt ?? recordedAt` plus `minimumMonths`.
`CUSTOM` requires a basis. `aiLogRetentionStatus(record, now)` reports
`retained`, `remainingMs` and `disposalEligible`; `canDisposeAiLogRecord`
returns true only after `retainUntil` and only when no legal hold applies.
Retention is a minimum: keeping logs longer is allowed.

### Reissue persistence

Each record has a stable `logicalId`, a 1-based `revision`, and for revisions
above 1 a `supersedes` digest equal to `aiLogRecordDigest(previousRevision)`,
plus `reissuedAt` and `reissueReason`. `reissueAiLogRecord` creates the next
revision from a new source record. An export keeps every prior revision;
`checkAiLogReissues` and the verifier fail when a revision is dropped, a
revision number is skipped or duplicated, or a `supersedes` digest does not
match the prior revision. This is the persistence-across-reissued-logs check.

### Controlled export (`evidence.ai-log-export/1`)

`createAiLogExport` chains records with `previousRecordHash`/`recordHash`
(`recordHash = sha256(JCS(record without recordHash))`), computes the chain
head (`count`, `headDigest`, `chainDigest` with the checkpoint helpers),
records the export-level incident/release/model/policy binding, lists
`missingFields` (export-level and `records[i].<field>`) and sets `complete`
only when there are no missing fields and no reissue errors.
`signAiLogExport` signs the export. `aiLogExportDigest` is the digest linked
from `evidence.ai-incident/1` `logRefs`.

## Verification semantics

`verifyAiIncident(record, { now?, trustStore, logExport?, case?, timeline?,
draft?, maxFutureSkewMs?, keyValidityAt? })` returns
`evidence.ai-incident-verification/1`:

- `verified` is true when every integrity check passes: incident and role
  signatures under trusted keys valid at the verification time (or the
  supplied historical resolver), record/trigger ordering, role classification,
  release/model/policy bindings, severity history and ordering, corrective
  measure consistency, authority-case state/receipt consistency, computed
  deadlines, optional G4 case digest and AI_ACT classification match (and
  full G4 case/timeline verification when a timeline is supplied), optional
  log export digest ref, signature, chain, source digests, field provenance,
  retention minimums, reissue persistence and incident binding, and optional
  draft signature, incident binding, field derivation, unknown preservation,
  completeness consistency, escaped text/HTML and deadline binding.
- `complete` is true only when `verified` is true and the incident has no
  missing or explicitly unknown required fields, and any supplied log export
  and draft are complete.
- `legal_conformance` is always `NOT_ASSESSED`; `externalFiling` and
  `trustedTime` are always `false`.

`verifyAiLogExport(export, { now?, trustStore, incident?, maxFutureSkewMs?,
keyValidityAt? })` returns `evidence.ai-log-verification/1` with the same
`verified`/`complete` split, chain/field/retention/reissue checks and optional
incident binding.

## CLI

```bash
# verify the AI incident record with the linked G4 case/timeline, log export and draft
dirgha evidence ai-incident verify src/evidence/fixtures/trace-safety-g13/incident.json \
  --trust-store src/evidence/fixtures/trace-safety-g13/trust-store.json \
  --log-export src/evidence/fixtures/trace-safety-g13/log-export.json \
  --case src/evidence/fixtures/trace-safety-g13/g4-case.json \
  --timeline src/evidence/fixtures/trace-safety-g13/g4-timeline.jsonl \
  --draft src/evidence/fixtures/trace-safety-g13/draft.json \
  --now 2026-12-27T10:00:00Z

# compute the AI Act Art. 73 deadline
dirgha evidence ai-incident deadlines src/evidence/fixtures/trace-safety-g13/incident.json \
  --now 2026-12-27T10:00:00Z --text

# build an unsigned (or --key/--key-id signed) notification draft
dirgha evidence ai-incident draft src/evidence/fixtures/trace-safety-g13/incident.json \
  --now 2026-12-27T10:00:00Z --text

# validate a role classification
dirgha evidence ai-incident role src/evidence/fixtures/trace-safety-g13/role.provider.json --text

# adapt a Savvy receipt with the incident's exact model/policy/release binding
dirgha evidence ai-log adapt src/evidence/fixtures/trace-safety-g13/sources/savvy-original.json \
  --source savvy.signed-v1 --logical-id evt-0001 --retention ART_19_PROVIDER \
  --incident src/evidence/fixtures/trace-safety-g13/incident.json \
  --now 2026-12-27T10:00:00Z

# reissue a log record, preserving the prior revision link
dirgha evidence ai-log adapt src/evidence/fixtures/trace-safety-g13/sources/savvy-reissued.json \
  --source savvy.signed-v1 --retention ART_19_PROVIDER \
  --incident src/evidence/fixtures/trace-safety-g13/incident.json \
  --supersedes previous-record.json \
  --reissue-reason "Source log reissued after correcting the recorded outcome" \
  --now 2026-12-27T10:00:00Z

# export adapted records (JSON array or JSONL) and verify the export
dirgha evidence ai-log export records.jsonl --export-id ai-log-export-2026-12-27-001 \
  --incident src/evidence/fixtures/trace-safety-g13/incident.json \
  --key signing-key.pem --key-id ai-log-export-2026 --now 2026-12-27T10:00:00Z
dirgha evidence ai-log verify src/evidence/fixtures/trace-safety-g13/log-export.json \
  --trust-store src/evidence/fixtures/trace-safety-g13/trust-store.json \
  --incident src/evidence/fixtures/trace-safety-g13/incident.json \
  --now 2026-12-27T10:00:00Z --text
```

`ai-incident verify` and `ai-log verify` exit `0` when `verified` and
`complete` are both true, `1` when a report was produced but verification or
completeness failed, and `2` for malformed, unsupported or missing input.
`ai-incident deadlines|draft|role` and `ai-log adapt|export` exit `0` on
success and `2` on invalid input. `--key`/`--key-id` sign `ai-incident draft`,
`ai-incident role` and `ai-log export`; both flags are required together.

The committed fixture under `src/evidence/fixtures/trace-safety-g13/` is a
synthetic provider-side AI Act serious-incident record for a hiring screener
(Annex III employment, applicability date 2027-12-02) linked to a G4 case and
timeline and a controlled log export with five records: an original Savvy
signed-v1 receipt, a Dirgha decision receipt, model-version and policy-version
records, and a reissued Savvy receipt (revision 2 superseding revision 1).
`role.deployer.json` asserts the deployer role for the same system binary
under a different intended purpose; `role.not-high-risk.json` is a
non-high-risk GPAI-only profile. Negative artifacts under `artifacts/` cover
tampered/unsigned/expired-key/unknown-key/future/bad-order incidents, an
unknown-fields incident, deployer/not-serious/death/widespread variants,
tampered/short-retention/reissue-dropped/reissue-tampered/unsigned/missing-
field log exports, and tampered/unsigned/external-filing drafts. Fixture keys
are deterministic test-only seeds; the trust store contains public keys only.

## Boundaries

- No legal conformance, certification or filing claim; role, severity,
  authority-case and notification decisions remain the accountable owner's.
- No automatic filing to any authority and no network calls.
- No trusted time: verification time is caller-supplied or the local clock.
- No native verification of Savvy/Dirgha source signatures (G6 owns that);
  the adapter records `nativeVerification: "NOT_PERFORMED"`.
- No rebuild of G1–G4 or G6; G4's incident case, timeline, classification and
  deadline engine are reused as-is.
- No secrets, competitor names or retracted figures.
