# Evidence surfaces vs the canonical receipt

One canonical record exists: the `dirgha.decision-receipt/1` receipt signed
in `src/evidence/decision-receipt.ts`, exported in a
`dirgha.evidence-bundle/1` bundle. Every other surface below is a projection
of (or a parallel record to) that receipt. This file states exactly what
each surface emits so nobody has to guess where a field went. No format
migration is forced by this audit: each surface keeps its own verifier, and
the divergences are documented limitations, not silent gaps.

## 1. Canonical receipt (CLI, Control Plane ingest, modules)

- Record: `schema`, `receiptId?`, `actionId`, `actionDigest`
  (`sha256:<base64url-or-hex>`), `decision`
  (`ALLOW|DENY|INDETERMINATE|ESCALATE`), `reasonCode`, `policy` (object),
  `approvals[]`, `obligations[]`, `evidenceRefs[]`, `outcomeRef|null`,
  `issuedAt`, `issuer` (`key:sha256:<hex>` fingerprint or `null` before
  signing), `fieldDigests?` (per-signed-field `sha256:<hex>` digests,
  covered by the signature), `signature {alg:"Ed25519", kid, value}`.
- Signature: Ed25519 over the RFC 8785 canonical payload (everything except
  `signature`). Verifiers: canonical `verifyReceipt`/`verifyBundle` here and
  the Control Plane mirror
  (`packages/control-plane/src/evidence/verify.ts`, PEM keys).
- Tamper errors name the field: `tampered field: decision` (etc.) from
  `fieldDigests`, plus the legacy `signature verification failed`. Legacy
  receipts without `fieldDigests` verify by signature alone. The Control
  Plane mirror ignores `fieldDigests` (verdict identical, no field naming
  yet — L6 owns that surface).
- Truncation: a signed checkpoint
  (`dirgha.evidence-checkpoint/1`: `count`, `headDigest`, `chainDigest`,
  `createdAt`, `issuer`, `signature`) is written outside the ledger
  directory on every `EvidenceLedger.append()` and embedded in JSON bundle
  exports. Verification fails with `truncated:` when fewer receipts are
  present than the checkpoint covers. JSONL export carries receipts only —
  no checkpoint — so JSONL bundles cannot detect truncation by themselves.
- DSSE: `exportDsseReceipt` wraps one signed receipt in a DSSE envelope
  (PAE signature + inner receipt signature, both checked by
  `verifyDsseReceipt`). Same key, PEM, offline.

## 2. Gateway audit ledger ("gateway trace")

- Code: `src/gateway/interceptor.ts` (`S2LedgerEntry`,
  `verifyGatewayAuditLedger`).
- Record per entry: `hashVersion:2`, `index`, `timestamp`, `tool`, `action`,
  `target`, `verdict` (`ALLOW|ESCALATE|REFUSE`), `reason`, `prevHash`,
  `hash`, `ed25519_pubkey_hex?`, `ed25519_sig_hex?` (hex keys, not PEM).
- Chain: SHA-256 over a JSON-array material string
  (`["dirgha-gateway-audit-v2", …]`); each entry signs its own `hash`.
- Truncation: already detected — signed tip/high-water files live in the
  audit-trust directory (`~/.dirgha/audit-trust/`), outside the data dir,
  and verification fails closed when the ledger does not reach the tip.
- vs canonical: no `actionDigest`, `policy`, `approvals`, `obligations`,
  `evidenceRefs`, `outcomeRef`, `issuer`, or `reasonCode`. `verdict` uses
  `REFUSE` where the canonical receipt uses `DENY`. It is a parallel
  per-tool activity record, **not** a canonical receipt and not verifiable
  by `verifyBundle`. Mapping, where it exists: `tool/action/target` ~
  action subject, `verdict` ~ `decision` (vocabulary differs), `index` ~
  ledger count, `hash` ~ checkpoint head.

## 3. Rust host receipt

- Code: `crates/dirgha-core/src/host.rs` (`Receipt`, `verify_receipt_chain`),
  appended by `crates/dirgha-hostd`.
- Record: `schema:"dirgha.host.receipt/v1"`, `seq`, `host_id`, `action_id`,
  `verb`, `containment`, `command_digest` (BLAKE3 of the command; the
  command itself is not stored), `exit_code|null`, `stdout_digest`,
  `stderr_digest` (BLAKE3), `timed_out`, `duration_ms`,
  `completed_at_unix`, `prev_hash`, `entry_hash`, `alg?`, hex public key and
  signature fields (`ed25519_pubkey_hex`/`ed25519_sig_hex`, also used for
  ML-DSA-44/65 encodings).
- Chain: BLAKE3 over newline-joined chain material; signature over
  `entry_hash`. Anchored segments (`crates/dirgha-core/src/segment.rs`):
  signed segment heads + an anchor root let a verifier fail closed on a
  missing segment, a count mismatch, or a head mismatch — i.e. truncation
  of an anchored run is detected in the Rust surface already.
- vs canonical: this is an execution-outcome record for a remote host, not
  a policy decision record: no `decision`, `policy`, `approvals`,
  `actionDigest`, or `outcomeRef` in canonical form; `command_digest` and
  output digests have no canonical counterpart. It references the same
  `action_id` an envelope carried. Not verifiable by `verifyBundle`; do not
  feed host receipts into the canonical verifier (or vice versa).

## 4. Policy trace documents

- Code: `src/safety/lokahi-trace.ts` (`TraceDocument`,
  `verifyTraceDocument`); used by `dirgha demo` and the control-plane API.
- Record: `schemaVersion:"dirgha.lokahi-trace.v1"`, `traceId`, `createdAt`,
  `workspace`, `entryCount`, `chainHead`, `entries[]`
  (`seq`, `ts`, `kind`, `subject`, `verdict`
  `ALLOW|REFUSE|ESCALATE|APPROVED|INFO`, `reason`, `detail`, `prevHash`,
  `hash`), plus signer fingerprint/signature over the whole document.
- Truncation: the signed summary binds `entryCount`+`chainHead`, so a
  truncated tail fails (`chain_head_mismatch` or signature failure).
- vs canonical: a trace is a sequence of policy events, not one decision
  receipt: no `actionDigest`/`approvals`/`outcomeRef` binding per receipt.
  Verdict vocabulary again uses `REFUSE`, not `DENY`.

## 5. Module host bundles

- Code: `src/modules/evidence-canonical.ts`.
- `canonicalBundleToHostBundle` verifies a canonical bundle with the
  pinned key, then flattens `evidenceRefs` (deep-cloned) under the single
  shared `actionId`. Decisions, signatures, policy, and bundle metadata are
  deliberately **not** carried into the host bundle — mapping is not module
  verification. The reverse helpers only convert references; they create
  and sign nothing.
- Note the schema-string collision: the host bundle also uses
  `dirgha.evidence-bundle/1` but shapes it as `{actionId, evidenceRefs}`,
  which `verifyBundle` rejects (no `receipts` array). Same tag, different
  shape — always check the shape before choosing a verifier.

## 6. Desktop app-server tool receipts

- Code: `app_server/gate.py` (`check_tool`), projected by
  `app_server/_upstream/core/application/turn_projection.py` into the SQLite
  `items` payload.
- Record: a canonical `dirgha.decision-receipt/1` receipt with
  `receiptId: "sha256:<hex>"` over the unsigned receipt, `actionId`
  `"<tool>:<callId>"`, `actionDigest: "sha256:<hex>"` over the canonical tool
  arguments, `decision` `ALLOW|DENY|ESCALATE`, `reasonCode` from the kernel
  rule, `policy` carrying the kernel verdict and signed `auditEntry`,
  `approvals: []`, `obligations: []`, `evidenceRefs: []`, `outcomeRef: null`,
  `issuer: null`, `signature: null`.
- The receipt is unsigned by the app-server: the kernel's Ed25519 signature
  covers its audit entry, not this receipt. The desktop therefore shows
  `recorded`, not `signed` or `verified`. A missing kernel, kernel error,
  missing audit entry or invalid audit chain fails closed with
  `UNMEASURABLE` and no receipt.
- The native e2e stub's `dirgha.native-e2e-receipt/1` (`simulated: true`,
  `source: "native-e2e-stub"`) remains simulated test evidence and is not a
  production receipt.

## 7. Release dossier (`evidence.release/1`)

- Code: `src/evidence/release-dossier.ts` (schema, trust store, signing) and
  `src/evidence/release-verify.ts` (profile-driven offline verifier).
- Record: `schema`, `releaseId`, `createdAt`, `subject { product, version,
  commit }`, optional `source` (review diff ref + commits, tree digest,
  attested source digest), `build` (provenance ref, image digest,
  reproducibility), `policy` (id, version, digest, head, artifact ref),
  `annexes[]` (id, kind, path, sha256, bytes), `approvals[]` (role, identity,
  approvedAt), `deployment` (environment, target, deployer, deployedAt,
  outcome), `sensitivity` (classification, personal-data/secrets flags,
  manifest), `customerAcceptance`, `clauses` (`present` / `unknown` /
  `not_applicable`), `chain` (ledger + checkpoint refs) and `signature
  {alg:"Ed25519", kid, value}`.
- Signature: Ed25519 over the RFC 8785 canonical payload (everything except
  `signature`). Keys come from an out-of-band `evidence.trust-store/1` trust
  store; key validity is checked at the caller-supplied verification time.
- Verification: `dirgha evidence verify <dossier> --profile <profile.json>
  --trust-store <trust.json>` reports `verified` (integrity: signature, key
  validity, hashes/lengths, chain/checkpoint, expected bindings) and
  `complete` (profile clauses/artifacts) separately, with `missing`,
  `unknown` and `not_applicable` clauses kept apart. `legal_conformance` is
  always `NOT_ASSESSED`; `trustedTime` is always `false`.
- vs canonical: a dossier is an envelope over the canonical evidence layer,
  not a replacement receipt. Its `chain` section binds a canonical ledger and
  signed checkpoint; it does not grant permission or prove legal conformance.
  Docs: `docs/evidence-release-dossier.md`.

## 8. Trace-Safety G3 receipts and external anchor

- Code: `src/evidence/deployment-receipt.ts`; folded into the dossier
  verifier in `src/evidence/release-verify.ts`.
- Records: `evidence.deployment/1` (release digest + instance/environment/
  config digest/endpoints + observed deployment result), `evidence.rollback/1`
  (observed rollback or safe-stop result linked to the release and optionally
  to the deployment receipt digest) and `evidence.anchor/1` (signed external
  anchor of the chain checkpoint head and release digest).
- Verification: Ed25519 over RFC 8785 canonical JSON, trust-store key validity
  at the verification time, clock-skew checks, observed-result predicates
  (`observed`/`deployed`, `observed`/`succeeded`), anchor binding/truncation/
  staleness/detachment. `legal_conformance` stays `NOT_ASSESSED`,
  `trustedTime` stays `false`; a claimed qualified time source fails closed.
- vs canonical: these are envelopes over the release dossier and its chain,
  not replacement receipts; they do not prove authorized authority (G2) or
  legal conformance. Docs: `docs/evidence-trace-safety-g3.md`.

## 9. Authority layer (`evidence.authority-policy/1`, `evidence.authority-attestation/1`)

- Code: `src/evidence/authority.ts` (policy/attestation schemas, signing, key
  lifecycle state, authority evaluation) and `src/evidence/authority-verify.ts`
  (pinned-root policy verification, attestation verification, release dossier
  authority verification and combined release+authority verification).
- Policy: `schema`, `policyId`, `version`, `issuedAt`, optional validity
  window, `root { keyId, algorithm, fingerprint }` (no root key material),
  `keys[]` (keyId, epoch, publicKeyPem, status, notBefore/notAfter,
  revokedAt, rotation links), `roles[]` (allowed customer roles and workload
  identities, `distinctFrom`, `requiresSignature`), `authorities[]` (subject,
  workload identity, customer role, roles, bound key ids, valid-at window,
  status/revocation) and `signature` by the pinned root key.
- Attestation: `schema`, `attestationId`, `subject`, `role`,
  `workloadIdentity`, `customerRole`, `subjectDigest`, `issuedAt`, `note?`
  and `signature {alg:"Ed25519", kid, value}` over the canonical payload.
- Verification: `dirgha evidence authority verify <attestation> --policy
  <policy.json> --root <root.pem>` and `dirgha evidence authority
  verify-dossier <dossier> --policy <policy.json> --root <root.pem>` emit
  `evidence.authority-verification/1`; `dirgha evidence verify <dossier>
  --profile <profile.json> --authority-policy <policy.json> --authority-root
  <root.pem>` emits `evidence.release-authority-verification/1` combining
  the G1 release report with the authority report. Combined mode also
  accepts G3 `--anchor`, `--max-anchor-age-ms`, `--deployment` and
  `--rollback` inputs and evaluates their signing keys at signing time. Key
  validity is evaluated at each signature's signing time (historical trust);
  a key or grant that is expired or revoked at verification time is a
  warning, not a silent acceptance. `legal_conformance` is always
  `NOT_ASSESSED`; `trustedTime` is always `false`.
- vs canonical: the authority layer authorizes roles and key lifecycle; it
  does not replace the canonical receipt or the release dossier envelope.
  Docs: `docs/evidence-authority.md`.

## 10. Trace-Safety G4 incident case, timeline and DORA report pack

- Code: `src/evidence/incident.ts` (case/timeline schemas, classification,
  per-regime deadline engine, DORA report pack drafts and escaping) and
  `src/evidence/incident-verify.ts` (offline verifier and text rendering).
- Records: `evidence.incident/1` (release/model/environment, trigger, owner,
  evidence refs, impact, unknowns, root cause, prevention actions,
  notifications, per-regime classification history and `timelineHead`),
  `evidence.incident-timeline-event/1` (signed append-only events chained by
  `previousEventHash`/`eventHash`), `evidence.incident-report-pack/1`
  (initial/intermediate/final DORA drafts, always `DRAFT` and
  `externalFiling: false`) and `evidence.incident-verification/1`.
- Verification: Ed25519 over RFC 8785 canonical JSON, trust-store key
  validity at verification time, timeline sequence/link/hash/head binding,
  classification consistency, trigger ordering, unknown preservation,
  escaped draft text/HTML recomputation and deadline binding.
  `legal_conformance` stays `NOT_ASSESSED`, `externalFiling` stays `false`
  and `trustedTime` stays `false`; no network calls and no automatic filing.
- vs canonical: the incident case and report pack are parallel records that
  reference canonical receipts, release dossiers and G3 receipts by digest;
  they do not replace the canonical receipt or prove legal conformance.
  Docs: `docs/evidence-trace-safety-g4.md`.

## 11. Receipt bridge (`evidence.bridge-payload/1` in `dirgha.receipt-chain-entry/v1`)

- Code: `src/evidence/receipt-bridge.ts`.
- Record: a canonical `dirgha.receipt-chain-entry/v1` entry wrapping a signed
  `dirgha.receipt/v1` receipt of kind `evidence.bridge`. The payload is
  `evidence.bridge-payload/1`: `adapter {id, version}`, `source {format,
  version, kind, digest, record}` (lossless source record plus
  `sha256:<hex>` over its RFC 8785 canonical JSON), adapter-derived `meaning`,
  and `native {state, algorithm, keyId, keyFingerprint, reason}`.
- Adapters (version 1): `savvy.signed-v1` (Savvy signed-v1 records, Ed25519
  over `savvy-receipt-v1\0` + JCS body, key id `ed25519:<sha256(raw key)>`),
  `savvy.legacy-hash-chain` (unsigned `{seq, prev, kind, payload, hash}`,
  always `legacy-unchecked`), `dirgha.decision-receipt`
  (`dirgha.decision-receipt/1`, signed or unsigned) and
  `abundance.order-receipt` (`abundance.order-receipt.v1` order/escrow
  receipt bundle, unsigned, always `legacy-unchecked`).
- Verification: `dirgha evidence bridge verify <entries.jsonl> (--trust-store
  <bridge-trust.json> | --bridge-public-key <public.pem>)
  [--source-trust-store <trust.json>] [--now <RFC3339>]`
  emits `evidence.bridge-verification/1` and checks chain linkage, canonical
  receipt signatures, source digest binding, kind/meaning validation and
  native source verification. Per-entry state is `verified`,
  `legacy-unchecked` or `failed`; a legacy/unsigned source is never promoted
  to `verified`. Unknown adapters, adapter versions, source formats and
  source versions fail closed. `legal_conformance` stays `NOT_ASSESSED` and
  `trustedTime` stays `false`.
- vs canonical: the bridge is an adapter into the canonical chain entry
  format, not a new receipt dialect; the source record stays lossless in the
  payload and keeps its own native verifier. Docs:
  `docs/evidence-trace-safety-g6.md`.

## 12. Trace-Safety G9 AI system, GPAI model and governance pack

- Code: `src/evidence/ai-governance.ts` (record schemas, per-deployment
  classification rules, applicability dates, change binding, oversight
  events and pack builder) and `src/evidence/ai-governance-verify.ts`
  (offline verifier and escaped text rendering).
- Records: `evidence.ai-system/1` (system identity/version, provider or
  deployer role, intended purpose, per-deployment Annex III classification
  decision with date and rationale or Art. 6(3) exemption basis, model
  identity/version, data governance summary, human oversight assignment and
  event links, instructions-for-use reference, risk/performance/quality/bias
  test references and unknowns), `evidence.gpai-model/1` (GPAI provider role,
  model version, Annex XI/XII references, copyright policy and
  training-content summary references, Art. 51 systemic-risk classification
  and evaluation/adversarial test references), `evidence.oversight-event/1`
  (named-operator block/review/interrupt event linked into the record),
  `evidence.ai-change/1` (model/data/instructions/oversight change binding a
  prior record to its next version), `evidence.ai-governance-pack/1`
  (container for one deployment profile) and
  `evidence.ai-governance-verification/1`.
- Classification: decided once per real deployment (`deploymentId`), never by
  target sector. The `gpai-only` and `annex-iii-hiring` profiles carry
  disjoint obligation sets and cannot cross-inherit obligations; a record
  classified for one deployment or profile cannot be verified for another.
  Applicability dates: GPAI 2025-08-02, Art. 50 transparency 2026-08-02,
  Annex III high-risk 2027-12-02 (Regulation (EU) 2024/1689 as amended by
  Regulation (EU) 2026/1744).
- Change binding: a model or data change requires a new record version and a
  new record; the prior record's authorization is broken and prior evidence
  (test refs, instructions, oversight event links) is not inherited.
- Verification: Ed25519 over RFC 8785 canonical JSON, trust-store key
  validity at verification time (or signing time with a historical resolver),
  classification consistency, deployment/profile binding, GPAI model binding,
  oversight event binding and interruption invariants, change binding,
  missing required fields → `complete: false`, explicit unknowns →
  `complete: false`. `legal_conformance` stays `NOT_ASSESSED` and
  `trustedTime` stays `false`; no network calls.
- vs canonical: the AI governance pack is a parallel record that references
  canonical receipts, release dossiers and G3/G4 records by digest; it does
  not replace the canonical receipt or prove legal conformance.
  Docs: `docs/evidence-trace-safety-g9.md`.

## 13. Trace-Safety G12 CRA vulnerability intake, support period and Art. 14 report pack

- Code: `src/evidence/vulnerability.ts` (support-period, vulnerability-report,
  security-advisory and CRA report-pack schemas, lifecycle helpers, deadline
  projection onto the G4 engine, escaping and rendering) and
  `src/evidence/vulnerability-verify.ts` (offline verifier and text
  rendering).
- Records: `evidence.support-period/1` (product, support start/end, update
  channel, end-of-support notice, owner), `evidence.vulnerability-report/1`
  (release dossier binding, reporter channel, affected version range,
  severity, exploitation status, owner, acknowledgment, timestamps,
  remediation, customer evidence refs, evidence refs, unknowns and support
  snapshot), `evidence.security-advisory/1` (escaped text/HTML advisory,
  affected versions, fixed version, workaround, severity, publication state,
  optional justified not-affected statement) and `evidence.cra-report-pack/1`
  (early-warning, 72h and final drafts, always `DRAFT` and
  `externalFiling: false`).
- Deadlines: `computeVulnerabilityDeadlines` reuses the G4
  `computeIncidentDeadlines` engine for CRA Art. 14(2) (24h/72h, 14-day final
  after a corrective or mitigating measure is available) and Art. 14(4)
  (24h/72h, one-month final after the 72h incident notification); Art. 14(2)
  clocks are `NOT_APPLICABLE` unless the vulnerability is actively exploited.
- Verification: Ed25519 over RFC 8785 canonical JSON, trust-store key
  validity at verification time (or signing time with a historical resolver),
  support-period binding and flagging, advisory binding/severity/exploitation/
  fixed-version consistency/rendering/not-affected evidence, report-pack field
  derivation, unknown preservation, escaped draft text/HTML and full deadline
  binding at the pack's `generatedAt` (summary deadline recomputed at
  verification time). `legal_conformance` stays `NOT_ASSESSED`,
  `externalFiling` stays `false` and `trustedTime` stays `false`; no network
  calls, no automatic filing and no public disclosure.
- vs canonical: the vulnerability report, support period, advisory and CRA
  report pack are parallel records that reference canonical receipts, release
  dossiers and G3 receipts by digest; they do not replace the canonical
  receipt or prove legal conformance. Docs:
  `docs/evidence-trace-safety-g12.md`.

## Known limitations (accepted, documented)

1. Four verdict vocabularies coexist (`DENY` canonical, `REFUSE` in the
   gateway ledger and traces). No surface renames another surface's values.
2. Key encodings differ per surface: PEM (canonical, CP, DSSE), raw hex
   (gateway, Rust host). A public key from one surface is not directly
   usable in another surface's verifier.
3. Truncation detection exists per surface (canonical checkpoint, gateway
   signed tips, Rust anchors, trace signed summary) but proofs do not
   transfer across surfaces.
4. The Control Plane mirror verifier does not yet name tampered fields or
   check bundle checkpoints; verdicts still agree on accept/reject.
