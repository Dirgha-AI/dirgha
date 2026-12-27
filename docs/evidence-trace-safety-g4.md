# Trace-Safety G4 — incident case, append-only timeline and DORA report pack

<!-- evidence: src/evidence/__tests__/incident.test.ts -->

G4 adds the incident case model, an append-only signed timeline, a
per-regime classification and deadline engine, and escaped DORA report pack
drafts (initial, intermediate, final). It builds on the G1–G3 evidence layer
(`docs/evidence-release-dossier.md`, `docs/evidence-trace-safety-g3.md`,
`docs/evidence-authority.md`) without changing those envelopes.

A valid signature proves integrity and key possession only. It does not prove
legal conformance, certification, factual truth, that a classification is
legally correct, or that any notification was filed. `legal_conformance` is
always `NOT_ASSESSED`, `externalFiling` is always `false`, and `trustedTime`
is always `false`. The product never contacts an authority or files a report.

## Schemas

| Schema | Purpose |
|---|---|
| `evidence.incident/1` | Signed incident case: release, model, environment, trigger/time, owner, evidence refs, impact, unknowns, root cause, prevention actions, notifications, per-regime classification, timeline head. |
| `evidence.incident-timeline-event/1` | Signed append-only timeline event chained by `previousEventHash`/`eventHash` and bound into the case `timelineHead`. |
| `evidence.incident-report-pack/1` | Signed DORA report pack draft for one stage (`initial`, `intermediate` or `final`), always `status: "DRAFT"` and `externalFiling: false`, recording the `reportContext` and any `doraExtension` inputs used to compute its deadline. |
| `evidence.incident-verification/1` | Offline verification report with `verified`, `complete`, per-regime deadlines, deadline warnings, checks and limitations. |

Every envelope is Ed25519-signed over the RFC 8785 canonical JSON of every
member except `signature` and verified offline against an out-of-band
`evidence.trust-store/1` trust store with key validity at the caller-supplied
verification time (or a supplied historical key-validity resolver).

## Incident case (`evidence.incident/1`)

| Field | Content |
|---|---|
| `incidentId`, `createdAt`, `title`, `summary` | Incident identity and description. |
| `release` | `{ releaseId, releaseDigest }` binding the incident to an exact `evidence.release/1` dossier digest. |
| `model` | Optional `{ modelId, version, digest? }` for model-linked incidents. |
| `environment` | `{ name, instanceId?, region? }`. |
| `trigger` | `{ kind, source, occurredAt, detectedAt, awarenessAt, description? }`. `occurredAt` and `awarenessAt` may be `null` when unknown; `detectedAt` is required. |
| `owner` | `{ identity, role?, keyId? }` — the named incident owner. |
| `evidenceRefs` | Unique `{ id, kind, digest, ref?, description? }` refs linking the case to the release dossier, deployment/rollback receipts, anchor, ledger, checkpoint, decision receipts, tool traces, logs, scans or other evidence. `ref` must be a safe relative path. |
| `impact` | Structured DORA Art. 18 / 2024/1772 impact fields: clients/counterparts/transactions, reputational impact, duration and service downtime, geographical spread, data losses (availability/authenticity/integrity/confidentiality), critical services, incident type, threat techniques, affected functions/infrastructure, client financial impact, other authority reporting, IoCs, economic impact and recurring incidents. Unknown values are `null`. |
| `origin`, `continuity` | Third-party/other-financial-entity origin and business continuity plan activation (nullable). |
| `recovery` | `recoveredAt`, `resolvedAt`, `rootCauseAddressedAt`, `resolutionSummary`, `temporaryMeasures`, `permanentResolutionDiffers`, `resolutionAuthorityInfo`, `remedyAvailableAt` (nullable). |
| `rootCause` | `{ status: UNKNOWN|SUSPECTED|CONFIRMED, summary, category, detail, determinedAt, evidenceRefs[] }`. |
| `preventionActions` | `{ id, description, owner, status, dueAt?, completedAt? }[]` — actions to avoid repetition. |
| `unknowns` | Explicit `{ field, reason, owner?, dueAt? }[]`; preserved in every report pack and matched by ITS field id or case path. |
| `notifications` | `{ id, regime, stage, submittedAt, recipient?, channel?, receiptRef?, receiptDigest?, note? }[]` — facts recorded by the accountable owner; the product never submits. `stage` must be a valid stage for the regime (`INCIDENT_NOTIFICATION_STAGES`), and verification checks that `submittedAt` is not before `awarenessAt` and that later stages are not submitted before the stages they follow (`notifications.order`). |
| `classification` | `{ status, severity, regimes, history }` — per-regime decisions with append-only history. |
| `timelineHead` | `{ count, headDigest, chainDigest }` over the signed timeline events. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null` for an unsigned draft. |

## Append-only timeline (`evidence.incident-timeline-event/1`)

Each event carries `incidentId`, contiguous `seq` from `0`, `at`,
`recordedAt`, `kind` (`detection`, `awareness`, `classification`,
`escalation`, `containment`, `recovery`, `notification`, `evidence`,
`root-cause`, `prevention-action`, `update`, `other`), `actor`, `summary`,
`evidenceRefs` (ids that must exist in the case `evidenceRefs`),
`previousEventHash`, `eventHash` and `signature`.

- `eventHash` is `sha256:<hex>` over the canonical event without `eventHash`
  and `signature`; `previousEventHash` is the previous event's `eventHash`
  (or `null` for `seq: 0`).
- `timelineHead` is `{ count, headDigest, chainDigest }` computed with the
  same canonical head/chain digest helpers as the evidence checkpoint. It is
  inside the signed case, so truncating, reordering or replacing timeline
  events fails `timeline.head` offline.
- `appendIncidentTimelineEvent` creates and signs the next event, updates
  `timelineHead` and re-signs the case. The previous case version remains
  verifiable against the previous timeline prefix.
- Verification checks incident binding, contiguous sequence, `previousEventHash`
  links, recomputed `eventHash`, signatures, `recordedAt >= at`, evidence-ref
  resolution and the `timelineHead` binding. An actor `keyId` that differs
  from `signature.kid` is a warning, not a failure.

## Classification workflow

`classifyIncident(case, decision)` appends one decision to
`classification.history`, updates `classification.regimes[regime]` and
recomputes the overall status/severity (`MINOR < SIGNIFICANT < MAJOR`; all
not-applicable decisions yield `CLASSIFIED`/`MINOR`; no decisions yield
`PENDING`/`UNCLASSIFIED`). Reclassifying a regime appends a new decision and
keeps the prior one in history.

Each regime is classified independently:

| Regime | Reportable classification | Regime-specific fields |
|---|---|---|
| `DORA` | `severity: "MAJOR"` (major ICT-related incident under DORA Art. 18 and Delegated Regulation (EU) 2024/1772) | `criteria[]` from 2024/1772 Arts. 1–7: `clients_counterparts_transactions`, `reputational_impact`, `duration_service_downtime`, `geographical_spread`, `data_losses`, `critical_services_affected`, `economic_impact`. Required for a major incident. |
| `GDPR` | `severity: "SIGNIFICANT"` or `"MAJOR"` (personal data breach requiring Art. 33 notification); `MINOR` records no-risk/no-notification | — |
| `NIS2_BSIG` | `severity: "SIGNIFICANT"` or `"MAJOR"` (significant incident for a covered BSIG entity); `MINOR` is below the reportable threshold | — |
| `CRA` | `severity: "SIGNIFICANT"` or `"MAJOR"` | `track: "VULNERABILITY"` (actively exploited vulnerability) or `"INCIDENT"` (severe incident). Required. |
| `AI_ACT` | `severity: "MAJOR"` (serious incident under AI Act Art. 73) | `aiActCategory: "SERIOUS_INCIDENT"` (15 days), `"WIDESPREAD_OR_CRITICAL_INFRASTRUCTURE"` (2 days) or `"DEATH"` (10 days). Required. |

A decision with `applicable: false` must have `status: "NOT_APPLICABLE"` and
no severity/criteria/track/category. Every decision records `rationale`,
`classifiedBy` and `classifiedAt`.

### DORA classification criteria and materiality (2024/1772)

Delegated Regulation (EU) 2024/1772 specifies the Art. 18(1) criteria:
clients, financial counterparts and transactions (Art. 1), reputational
impact (Art. 2), duration and service downtime (Art. 3), geographical spread
(Art. 4), data losses (Art. 5), criticality of services affected (Art. 6) and
economic impact (Art. 7). Under Art. 8 an incident is major where it affects
critical services (Art. 6) and either the Art. 9(5)(b) data-loss threshold is
met or two or more other Art. 9 materiality thresholds are met (for example
more than 10% of clients or more than 100,000 clients, duration over 24h or
downtime over 2h for critical functions, impact in two or more Member States,
or costs/losses exceeding EUR 100,000). The case records the criteria and
rationale; the classification decision itself remains the accountable
owner's, not the product's.

## Deadline engine

`computeIncidentDeadlines(case, { now?, doraExtension? })` returns one entry
per clock for each regime that has a classification decision. Each entry
carries `id` (`REGIME:stage`), `regime`, `stage`, `label`, `citation`, `rule`,
`anchor`, `anchorAt`, `dueAt`, `extendedDueAt`, `warningAt`, `submittedAt`,
`status`, `remainingMs` and an optional `note`.

| Regime / stage | Anchor | Clock | Citation |
|---|---|---|---|
| `DORA:initial` | awareness and classification as major | As early as possible; no later than **4h after classification** and no later than **24h after awareness**; if classified more than 24h after awareness, within **4h of classification** | RTS (EU) 2025/301 Art. 5(1)(a), Art. 5(2) |
| `DORA:intermediate` | submission of the initial notification | At the latest **72h after the initial notification submission** | RTS (EU) 2025/301 Art. 5(1)(b) |
| `DORA:updated_intermediate` | recovery of regular activities (when after the initial submission) | Without undue delay, and in any case when regular activities are recovered | RTS (EU) 2025/301 Art. 5(1)(b) |
| `DORA:final` | submission of the intermediate or latest updated intermediate report | No later than **one month** after that submission | RTS (EU) 2025/301 Art. 5(1)(c) |
| `GDPR:authority_notification` | awareness | Without undue delay and where feasible within **72h** after awareness, unless unlikely to result in a risk | GDPR Art. 33(1) |
| `NIS2_BSIG:early_warning` | awareness | **24h** after becoming aware | BSIG §32(1); NIS2 Art. 23(4)(a) |
| `NIS2_BSIG:notification_72h` | awareness | **72h** after becoming aware (not after the early warning) | BSIG §32(1); NIS2 Art. 23(4)(b) |
| `NIS2_BSIG:final` | submission of the 72h incident notification | **One month** after the incident notification; interim report until closure | BSIG §32(1); NIS2 Art. 23(4)(d) |
| `CRA:early_warning` | awareness | **24h** after becoming aware | CRA Art. 14(2)(a), Art. 14(4)(a) |
| `CRA:notification_72h` | awareness | **72h** after becoming aware | CRA Art. 14(2)(b), Art. 14(4)(b) |
| `CRA:final` (vulnerability) | availability of a corrective or mitigating measure | **14 days** after the measure is available | CRA Art. 14(2)(c) |
| `CRA:final` (incident) | submission of the 72h incident notification | **One month** after that submission | CRA Art. 14(4)(c) |
| `AI_ACT:serious_incident_notification` | awareness | **15 days** normally; **2 days** for widespread infringement or serious critical-infrastructure incidents; **10 days** for death of a person (immediately after the provider or deployer has established, or as soon as it suspects, a causal relationship, and in any event not later than 10 days after awareness) | AI Act Art. 73(2), Art. 73(3), Art. 73(4) |

DORA clocks are not NIS2 24/72h clocks. The DORA initial deadline is
`min(awareness + 24h, classification + 4h)` when classification occurs within
24h of awareness, and `classification + 4h` when classification occurs later
(Art. 5(2)). If the classification time is unknown, the 24h awareness outer
bound is reported with a note; if awareness is unknown, `dueAt` is `null` and
the status is `UNKNOWN`.

RTS (EU) 2025/301 Art. 5(3) requires a delay explanation to the competent
authority without undue delay and no later than the missed time limit;
Art. 5(4)–(6) allow a weekend/bank-holiday extension to noon of the next
working day for eligible entities. Art. 5(5)/(6) exclude credit
institutions, central counterparties, trading venue operators and other
essential/important NIS2 entities from the initial and intermediate
extensions, while the final report remains eligible; significant or systemic
entities are subject to competent-authority decisions.

`doraExtension` is `{ eligible, excludedStages?, holidays?, utcOffsetMinutes? }`:

- `eligible` is `true`, `false`, or a per-stage object
  `{ initial?, intermediate?, final? }` (omitted stages default to `false`).
- `excludedStages` lists `initial`, `intermediate` and/or `final` stages that
  are never extended, overriding `eligible`.
- `holidays` lists `YYYY-MM-DD` bank holidays in the reporting entity's
  Member State; `utcOffsetMinutes` is a fixed offset in minutes (`-720` to
  `840`) used to determine the local date and noon of the next working day.
  The offset is fixed for the whole extension; DST transitions are not
  modelled, so the caller must supply the offset in force on the due date.
- The caller remains responsible for the entity-eligibility decision and the
  Member State's holidays and offset.

When a DORA stage is eligible and its `dueAt` falls on a weekend or supplied
holiday, `extendedDueAt` is noon local time on the next working day.
`extendedDueAt` is the operative deadline: `status`, `warningAt`,
`remainingMs`, `MET`/`LATE` comparisons, deadline warnings and the report
pack's deadline line all use `extendedDueAt ?? dueAt`. `dueAt` keeps the
unadjusted clock for transparency.

### Deadline statuses and warnings

`status` is one of `NOT_APPLICABLE`, `UNKNOWN` (missing awareness,
classification, remedy or other anchor), `AWAITING_TRIGGER` (clock starts on
a later submission), `PENDING`, `DUE` (inside the warning window),
`OVERDUE`, `MET` (submitted at or before the effective deadline
`extendedDueAt ?? dueAt`) or `LATE` (submitted after it). `warningAt` is the
effective deadline minus `min(24h, max(1h, window/4))`, where `window` is
the effective deadline minus `anchorAt`. Verification reports
`deadlineWarnings` for `DUE`, `OVERDUE` and `LATE` clocks; a deadline
warning is a fact, not an integrity failure.

## DORA report pack drafts (`evidence.incident-report-pack/1`)

`buildIncidentReportPack(case, { stage, reportContext?, generatedAt?, now?,
doraExtension? })` derives one stage's fields from the case and a
customer-supplied `reportContext` (submitting entity, entity type, contacts,
parent undertaking, reporting currency, authority reference, competent
authority). The pack is always `status: "DRAFT"`, `externalFiling: false` and
`legal_conformance: "NOT_ASSESSED"`. `signIncidentReportPack` signs it.

The pack records the normalized `reportContext` and the `doraExtension`
inputs used to compute its deadline (`null` when no extension options were
supplied). Because both are inside the signed pack, a verifier recomputes the
same deadline without re-supplying them; if a caller does supply
`--report-context` or `--dora-extension-*` alongside a signed pack, the
verifier compares them against the recorded values (`report.context`,
`report.dora_extension`) and fails on mismatch. The draft text and HTML
deadline line shows the unadjusted due time and, when present,
`(extended: <extendedDueAt>)`.

Field numbering follows Commission Implementing Regulation (EU) 2025/302
Annex I where applicable: general information `1.1`–`1.15` on every stage;
initial notification `2.1`–`2.10`; intermediate report `3.1`–`3.35`; final
report `4.0`–`4.16` plus `prevention_actions` (a Dirgha extension for the
actions to avoid repetition required by the W1 acceptance scenario). The pack
is not a claim of full ITS schema validation.

- **Unknowns are preserved.** `unknowns` is copied from the case; a field
  matches an unknown by ITS field id or case path. Any required field that is
  `null`, empty or explicitly unknown is listed in `missingFields` and sets
  `complete: false`. The final report additionally requires
  `rootCause.status === "CONFIRMED"` (`4.0`) and at least one prevention
  action (`prevention_actions`).
- **Escaped drafts.** `draftText` and `draftHtml` escape every dynamic value
  (`& < > " '` and all C0/DEL control characters, including newlines as
  `\u000a`), so a case string cannot forge report lines or markup. The JSON
  pack is the machine truth; verification recomputes both renderings and
  fails if they differ.
- **No automatic filing.** The pack has no submit path, no network call and
  no credentials. The accountable owner files manually through the competent
  authority's channel; `externalFiling` is always `false`.

## CLI

```bash
# verify a case, timeline and signed report pack offline
dirgha evidence incident verify src/evidence/fixtures/trace-safety-g4/case.json \
  --timeline src/evidence/fixtures/trace-safety-g4/timeline.jsonl \
  --trust-store src/evidence/fixtures/trace-safety-g4/trust-store.json \
  --report-pack src/evidence/fixtures/trace-safety-g4/report-final.json \
  --stage final --now 2026-12-27T10:00:00Z

# compute per-regime deadlines
dirgha evidence incident deadlines src/evidence/fixtures/trace-safety-g4/case.json \
  --now 2026-12-27T10:00:00Z --text

# build an unsigned escaped DORA draft report pack
dirgha evidence incident report src/evidence/fixtures/trace-safety-g4/case.json \
  --stage initial \
  --report-context src/evidence/fixtures/trace-safety-g4/report-context.json \
  --now 2026-12-27T10:00:00Z --text

# apply a DORA Art. 5(4)-(6) extension (all stages, UTC+1) and record it in the pack
dirgha evidence incident report src/evidence/fixtures/trace-safety-g4/case.json \
  --stage initial \
  --report-context src/evidence/fixtures/trace-safety-g4/report-context.json \
  --dora-extension-eligible all --dora-extension-utc-offset 60 \
  --now 2026-12-27T10:00:00Z

# verify a signed pack at a later clock using signing-time key validity
dirgha evidence incident verify src/evidence/fixtures/trace-safety-g4/case.json \
  --timeline src/evidence/fixtures/trace-safety-g4/timeline.jsonl \
  --trust-store src/evidence/fixtures/trace-safety-g4/trust-store.json \
  --report-pack src/evidence/fixtures/trace-safety-g4/report-initial.json \
  --stage initial --now 2027-06-01T00:00:00Z --key-validity-at-signing
```

`incident verify`, `incident deadlines` and `incident report` accept
`--dora-extension <path>` (a JSON options file) or the flag form
`--dora-extension-eligible <all|none|initial,intermediate,final>` with
optional `--dora-extension-holidays <YYYY-MM-DD,...>` and
`--dora-extension-utc-offset <minutes>`; the two forms cannot be combined.
`incident verify` also accepts `--key-validity-at-signing`, which evaluates
each signing key at its signature's signing time instead of the verification
clock. That preserves historical verification after a key's `notAfter`, but
it also means a compromised key remains trusted for signatures dated inside
its validity window; archival verification should record both the signing
time and the verification clock.

`incident verify` exits `0` when `verified` and `complete` are both true, `1`
when a report was produced but verification or completeness failed, and `2`
for malformed, unsupported or missing input. `incident deadlines` and
`incident report` exit `0` on success and `2` on invalid input.

The committed fixture is a synthetic DORA major ICT incident with a GDPR
notification clock, a six-event signed timeline, and signed initial,
intermediate and final report packs. Negative artifacts under `artifacts/`
cover tampered/unsigned/expired-key/unknown-key/future/bad-order cases,
truncated/reordered/tampered timelines, tampered/unsigned/wrong-incident/
external-filing report packs, and an unknowns case whose packs are verified
but incomplete. Fixture keys are deterministic test-only seeds; the trust
store contains public keys only.

## Verification semantics

`verifyIncidentCase(case, timeline, trustStore, options?)` returns
`evidence.incident-verification/1`:

- `verified` is true when every integrity check passes: case signature under
  a trusted key valid at the verification time (or at the signature's signing
  time when `keyValidityAt` is supplied), timeline signatures and hash chain,
  `timelineHead` binding, classification consistency, trigger ordering,
  notification stage/ordering (`notifications.order`), record timestamps not
  in the future beyond the skew allowance, root-cause evidence refs, and
  (when a report pack is supplied) its signature, incident binding, field
  derivation, unknown preservation, completeness consistency, escaped draft
  text/HTML, deadline binding, recorded report context and recorded DORA
  extension inputs (compared against any supplied `reportContext` /
  `doraExtension` via `report.context` and `report.dora_extension`).
- `complete` is true only when `verified` is true and the report pack for the
  requested stage has no missing or explicitly unknown required fields.
- `legal_conformance` is always `NOT_ASSESSED`; `externalFiling` and
  `trustedTime` are always `false`.

## Boundaries

- No legal conformance, certification or filing claim; classification and
  notification decisions remain the accountable owner's.
- No automatic filing to any authority and no network calls.
- No trusted time: verification time is caller-supplied or the local clock.
- No authority/role lifecycle in this layer (G2 is separate); a valid
  signature proves integrity and key possession only.
- No secrets, competitor names or retracted figures.
