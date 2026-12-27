# Trace-Safety G9 — AI system, model and GPAI governance pack

<!-- evidence: src/evidence/__tests__/ai-governance.test.ts -->

G9 adds the AI system record, the GPAI model record, per-deployment
classification rules, applicability dates, change binding, human oversight
assignment/events and an offline governance pack verifier. It builds on the
G1–G4 evidence layer (`docs/evidence-release-dossier.md`,
`docs/evidence-trace-safety-g3.md`, `docs/evidence-authority.md`,
`docs/evidence-trace-safety-g4.md`) without changing those envelopes.

A valid signature proves integrity and key possession only. It does not prove
legal conformance, certification, factual truth, that a classification is
legally correct, or that the referenced documents and tests are accurate.
`legal_conformance` is always `NOT_ASSESSED` and `trustedTime` is always
`false`. Verification is offline and makes no network calls.

## Schemas

| Schema | Purpose |
|---|---|
| `evidence.ai-system/1` | Signed AI system record: identity and version, provider/deployer role, intended purpose, per-deployment classification decision with date and rationale, model identity/version, data governance summary, human oversight assignment and event links, instructions-for-use reference, risk/performance/quality/bias test references and explicit unknowns. |
| `evidence.gpai-model/1` | Signed GPAI model record: model provider role, model version, Annex XI/XII documentation references, copyright policy and training-content summary references, Art. 51 systemic-risk classification and evaluation/adversarial test references. |
| `evidence.oversight-event/1` | Signed named-operator block, review or interrupt event linked into the AI system record. A block, interrupt or escalate event records that the side effect was interrupted before it occurred. |
| `evidence.ai-change/1` | Signed model, data, instructions, oversight or other change binding a prior AI system record to its next version. A new version requires a new record; prior evidence cannot be reused. |
| `evidence.ai-governance-pack/1` | Container binding one deployment profile to its AI system record, optional GPAI model record, oversight events and change records. |
| `evidence.ai-governance-verification/1` | Offline verification report with separate `verified` and `complete`, classification/applicability summary, missing fields, unknowns, oversight and change-binding summaries, checks, errors, warnings and limitations. |

Every signed record is Ed25519-signed over the RFC 8785 canonical JSON of every
member except `signature` and verified offline against an out-of-band
`evidence.trust-store/1` trust store with key validity at the caller-supplied
verification time (or a supplied historical key-validity resolver).

## AI system record (`evidence.ai-system/1`)

| Field | Content |
|---|---|
| `recordId`, `systemId`, `name`, `version`, `createdAt` | Record and system identity and version. |
| `deployment` | `{ deploymentId, profile, environment? }` — the real deployment and its profile (`gpai-only`, `annex-iii-hiring`, `annex-iii-exempt` or `transparency-only`). |
| `roles` | `{ role: "provider" \| "deployer" \| "both", providerIdentity?, deployerIdentity? }`. A provider or both role requires `providerIdentity`; a deployer or both role requires `deployerIdentity`. |
| `intendedPurpose` | `{ summary, useCases[], outOfScopeUses?, targetUsers? }`. |
| `classification` | `{ decision, profile, deploymentId, basis: "deployment", decidedAt, decidedBy, rationale, applicabilityDate, obligations[], annexIII?, exemptionBasis?, profiling?, sectorContext? }`. |
| `model` | `{ modelId, version, digest?, provider? }` — model identity and version. |
| `dataGovernance` | `{ summary, digest, trainingDataRefs?, personalData?, specialCategoryData?, dataQualityMeasures?, biasMitigation? }`. `digest` binds the data governance record; a data change updates it. |
| `humanOversight` | `{ assignment: { assignmentId, operatorId, operatorName, role, assignedAt, assignedBy, authorityRef? }, eventLinks[] }`. |
| `instructionsForUse` | `{ id, ref, digest, version?, mediaType?, description? }` — digest-bound reference to the instructions for use. |
| `testRefs` | `{ risk[], performance[], quality[], bias[] }` — digest-bound references to risk, performance, quality and bias tests. |
| `unknowns` | Explicit `{ field, reason, owner?, dueAt? }[]`; any explicit unknown prevents `complete`. |
| `supersedes` | Optional `sha256:<hex>` digest of the prior AI system record superseded by a change. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null` for an unsigned draft. |

## GPAI model record (`evidence.gpai-model/1`)

| Field | Content |
|---|---|
| `recordId`, `createdAt` | Record identity and creation time. |
| `model` | `{ modelId, version, digest?, provider? }` — must match the AI system record's model identity and version. |
| `providerRole` | `{ role: "GPAI_PROVIDER" \| "DOWNSTREAM_PROVIDER", identity }`. A `gpai-only` profile requires `GPAI_PROVIDER`. |
| `annexXiRefs` | Non-empty Annex XI technical documentation references. |
| `annexXiiRefs` | Non-empty Annex XII documentation references. |
| `copyrightPolicyRef` | Copyright policy reference. |
| `trainingContentSummaryRef` | Training-content summary reference. |
| `systemicRisk` | `{ classification: "SYSTEMIC_RISK" \| "NOT_SYSTEMIC_RISK" \| "UNKNOWN", decidedAt, decidedBy, rationale, thresholdBasis? }` — Art. 51 systemic-risk classification. `SYSTEMIC_RISK` requires `COMPUTE_GT_1E25_FLOP` or `COMMISSION_DESIGNATION`; `NOT_SYSTEMIC_RISK` requires `BELOW_THRESHOLD` or `OTHER`; `UNKNOWN` prevents `complete`. |
| `evaluationRefs` | Non-empty evaluation and adversarial test references. |
| `unknowns` | Explicit unknowns; any entry prevents `complete`. |
| `supersedes` | Optional digest of a prior GPAI model record. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null`. |

A GPAI model record must not carry an AI system `classification` or
`obligations` field; doing so fails `gpai_model.cross_inheritance`.

## Classification rules

Classification is decided once per real deployment (`deploymentId`), never by
target sector. `classifyAiDeployment` requires a `deploymentId` and an
`intendedPurpose`; a `sector` is recorded as `sectorContext` only and is never
the classification basis. A sector-only input is rejected.

| Profile | Decision | Obligations | Applicability date |
|---|---|---|---|
| `gpai-only` | `GPAI_ONLY` | `GPAI_ART_51`, `GPAI_ART_53`, `GPAI_ART_54`, `GPAI_ART_55`, `ART_50_TRANSPARENCY` | GPAI 2025-08-02; Art. 50 2026-08-02 |
| `annex-iii-hiring` | `HIGH_RISK_ANNEX_III` | Annex III high-risk set: `ANNEX_III_ART_6`, `9`, `10`, `11`, `12`, `13`, `14`, `15`, `17`, `18`, `19`, `26`, `27`, `43`, `47`, `48`, `49`, `72`, `73` | 2027-12-02 |
| `annex-iii-exempt` | `NOT_HIGH_RISK` with an Art. 6(3) exemption basis | `ART_50_TRANSPARENCY` | 2026-08-02 |
| `transparency-only` | `NOT_HIGH_RISK` with `exemptionBasis: "NOT_ANNEX_III"` | `ART_50_TRANSPARENCY` | 2026-08-02 |

- **Annex III hiring.** The `annex-iii-hiring` profile requires Annex III
  point 4 (employment, workers management and access to self-employment) and
  defaults the item to `recruitment_or_selection`. It cannot claim an Art. 6(3)
  exemption.
- **Art. 6(3) exemption.** The `annex-iii-exempt` profile requires the Annex
  III area considered and one of the Art. 6(3) bases (`NARROW_PROCEDURAL_TASK`,
  `IMPROVE_PREVIOUS_HUMAN_ACTIVITY`,
  `DETECT_PATTERNS_WITHOUT_REPLACING_HUMAN_ASSESSMENT`, `PREPARATORY_TASK`,
  `NO_SIGNIFICANT_RISK_OTHER`). Profiling of natural persons is always
  high-risk: `profiling: true` rejects the exemption.
- **Cross-inheritance prevention.** The `gpai-only` and `annex-iii-hiring`
  obligation sets are disjoint. A `gpai-only` record that claims an Annex III
  obligation (or carries an Annex III classification or exemption) fails
  `classification.cross_inheritance`; an `annex-iii-hiring` record that claims
  a GPAI obligation fails `classification.cross_inheritance`. A record
  classified for one deployment or profile cannot be verified for another
  (`deployment.binding`, `deployment.profile`, `classification.deployment`).
- **Applicability dates.** `aiActApplicability(profile, at)` reports each
  obligation's `appliesFrom` date and whether it is in force at the
  caller-supplied instant: GPAI obligations from 2 August 2025, Art. 50
  transparency from 2 August 2026 and Annex III high-risk obligations from
  2 December 2027 (Regulation (EU) 2024/1689 as amended by Regulation (EU)
  2026/1744). Verification reports `inForce` and `notYetInForce`; obligations
  not yet in force produce an `applicability.in_force` warning, not a failure.
  Whether an obligation applies to a specific deployment remains the
  accountable owner's legal assessment.

## Change binding

`createAiChangeRecord(priorRecord, input, key, keyId)` creates a signed
`evidence.ai-change/1` record binding the prior record digest, version, model
and data governance digest to the next version, model and data digest. A
change requires a new record version; a `model` change must change the model
identity, version or digest; a `data` change must change the data governance
digest.

`supersedeAiSystemRecord(priorRecord, change, updates, key, keyId)` builds and
signs the new AI system record. The new record must carry its own `recordId`,
version, model, data governance digest, instructions-for-use reference and
test references; prior test refs, instructions and oversight event links are
not inherited. The new record declares `supersedes` with the prior record
digest.

Verification enforces the binding against change records supplied in the pack:

- A record whose digest equals a valid change record's `previous.recordDigest`
  is superseded: `change.authorization` fails, `changeBinding.authorizationBroken`
  is `true`, and prior evidence cannot be reused.
- A record with `supersedes` requires a matching change record whose
  `next.recordVersion`, `next.model` and `next.dataDigest` match the record;
  a missing or mismatched change fails `change.binding`.
- A record whose version, model and data digest match a change's `next` state
  must declare `supersedes`; otherwise `change.binding` fails.
- An offline verifier cannot detect an unrecorded external model or data
  change; change records must be supplied with the pack.

## Human oversight

The AI system record names the assigned operator
(`humanOversight.assignment`: `assignmentId`, `operatorId`, `operatorName`,
`role`, `assignedAt`, `assignedBy`, optional `authorityRef`).

`createOversightEvent(record, input, operatorKey, operatorKeyId)` creates a
signed `evidence.oversight-event/1` event for the assigned operator binding the
action (`actionId`, `actionDigest`) and recording whether the side effect was
interrupted before it occurred. `linkOversightEvent(record, event, key, keyId)`
appends the event digest and summary to `humanOversight.eventLinks` and
re-signs the record; `recordOversightEvent` performs both steps.

- `block` requires decision `BLOCK`; `interrupt` requires `INTERRUPT`;
  `review` allows `ALLOW`, `BLOCK` or `ESCALATE`.
- `BLOCK`, `INTERRUPT` and `ESCALATE` require
  `interruptedBeforeSideEffect: true` and `sideEffectObserved: false`.
  `ALLOW` requires `interruptedBeforeSideEffect: false`.
- An event cannot precede the operator assignment, and an event for a
  different operator, assignment, system or deployment fails verification
  (`oversight.operator`, `oversight.binding`, `oversight.assignment_order`).
- At least one linked oversight event must verify for `complete`; a linked
  event that is not supplied fails `oversight.event` and `oversight.linked`.

## Verification semantics

`verifyAiGovernancePack(pack, trustStore, options?)` returns
`evidence.ai-governance-verification/1`:

- `verified` is true when every integrity check passes: pack and record
  schemas, Ed25519 signatures under trusted keys valid at the verification
  time (or at signing time when `keyValidityAt` is supplied), per-deployment
  classification consistency and non-cross-inheriting obligation sets,
  deployment/profile binding, GPAI model binding and provider role, oversight
  event binding and interruption invariants, change binding and record
  timestamps not in the future beyond the skew allowance.
- `complete` is true only when `verified` is true, every required field is
  present, at least one linked oversight event verified, the GPAI model record
  is present for a `gpai-only` profile, the systemic-risk classification is not
  `UNKNOWN`, and no explicit unknowns remain.
- Missing required fields are listed in `missingFields` and fail
  `fields.required`; a validly signed record with missing fields stays
  `verified: true` and becomes `complete: false`.
- `legal_conformance` is always `NOT_ASSESSED`; `trustedTime` is always
  `false`.

## CLI

```bash
# verify the committed GPAI-only pack offline
dirgha evidence ai verify src/evidence/fixtures/trace-safety-g9/pack.gpai-only.json \
  --trust-store src/evidence/fixtures/trace-safety-g9/trust-store.json \
  --now 2026-12-27T10:00:00Z

# verify the Annex III hiring pack after 2 December 2027
dirgha evidence ai verify src/evidence/fixtures/trace-safety-g9/pack.annex-iii-hiring.json \
  --trust-store src/evidence/fixtures/trace-safety-g9/trust-store.json \
  --now 2027-12-03T00:00:00Z --text

# verify a superseded prior record (exit 1: prior evidence cannot be reused)
dirgha evidence ai verify src/evidence/fixtures/trace-safety-g9/pack.gpai-only-superseded.json \
  --trust-store src/evidence/fixtures/trace-safety-g9/trust-store.json \
  --now 2026-12-27T10:00:00Z

# classify one real deployment
dirgha evidence ai classify src/evidence/fixtures/trace-safety-g9/classification-annex-iii-hiring.json

# report obligation applicability dates
dirgha evidence ai applicability --deployment-profile annex-iii-hiring \
  --now 2026-12-27T10:00:00Z --text
```

`ai verify` exits `0` when `verified` and `complete` are both true, `1` when a
report was produced but verification or completeness failed, and `2` for
malformed, unsupported or missing input. `ai classify` and `ai applicability`
exit `0` on success and `2` on invalid input.

The committed fixtures under `src/evidence/fixtures/trace-safety-g9/` are a
complete GPAI-only pack, a complete Annex III hiring pack, an Art. 6(3) exempt
pack, a transparency-only pack, a model-change supersession pair (prior record
plus change plus new record), and negative variants for missing fields,
tampering, unsigned records, an expired key, cross-inheritance in both
directions, deployment reuse, oversight operator mismatch, oversight
side-effect violation and explicit unknowns. Fixture keys are deterministic
test-only seeds; the trust store contains public keys only.

## Boundaries

- No legal conformance, certification or conformity-assessment claim;
  `legal_conformance` stays `NOT_ASSESSED` and classification decisions remain
  the accountable owner's.
- No network calls and no trusted time: verification time is caller-supplied
  or the local clock.
- Document and test references are digest-bound pointers; the verifier does
  not fetch or attest the referenced content.
- No authority/role lifecycle in this layer (G2 is separate); a valid
  signature proves integrity and key possession only.
- No secrets, competitor names or retracted figures.
