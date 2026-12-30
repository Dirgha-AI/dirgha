# ELN/LIMS records and Part 11-ready primitives

<!-- evidence: packages/lab-sdk/tests/eln-cli.test.ts -->

**Status:** implemented and tested controls slice. **This feature supports
controls; it is not validated and is not GxP or 21 CFR Part 11 compliant.**
The package provides tamper-evident primitives and role separation that a
regulated deployment can build on, but it does not supply a validation pack,
SOPs, infrastructure qualification, training records, PKI identity proofing,
or an audit by a qualified person. Do not describe a deployment as
"Part 11 compliant" or "GxP validated" on the basis of this package alone.

Package: `@dirgha/lab-eln` (`packages/lab-eln`). Runtime uses only Node
built-ins (`node:crypto`, `node:zlib`) and sibling lab packages; no network,
no hardware, no new runtime dependencies.

## What is implemented

### Versioned records (immutable)

`ElnStore` holds records with schema `dirgha.lab.eln-record/1`:

- `record_id`, `kind` (`experiment`, `sample`, `protocol`, `observation`,
  `report`), `title`, `created_at`, `author_id`, `head_version`, `status`,
  `versions[]`, `signatures[]`.
- Every version (`version`, `created_at`, `actor_id`, `roles`, `reason`,
  `content`, `content_sha256`, `prev_version_sha256`, `version_sha256`) is
  deep-frozen and hash-chained. `version_sha256` is the canonical-JSON SHA-256
  over the domain, `record_id` and version body (excluding `version_sha256`),
  so record identity is bound into the hash.
- Returned snapshots are deep copies; mutating a snapshot cannot mutate the
  store. `addVersion` is refused while a record is `in_review` or `approved`,
  and is allowed again after `rejected` (the new version starts as `draft`).
- `verifyElnRecordSnapshot` recomputes every content hash, version hash,
  chain link, signature hash, duplicate/replay checks, role/meaning checks and
  derived approval state. Any content, reason, timestamp, signature or chain
  tamper fails closed.

### Approval states

`draft` → (authored signature) → `in_review` → (reviewed signature) →
(approved or rejected signature) → `approved` or `rejected`.

- Approval or rejection requires a prior `reviewed` signature on the same
  version hash.
- Approved records are locked against new versions.
- Rejected records may be revised with `addVersion`, which resets status to
  `draft`; historical signatures remain verifiable against their own version
  hashes.

### Role matrix

Roles are `author`, `reviewer`, `approver` (unknown roles fail closed and
poison the actor's permissions).

| Permission | author | reviewer | approver |
|---|---|---|---|
| `create_record` | yes | no | no |
| `add_version` | yes | no | no |
| `sign_authorship` (`authored`) | yes | no | no |
| `sign_review` (`reviewed`) | no | yes | no |
| `approve_record` (`approved`) | no | no | yes |
| `reject_record` (`rejected`) | no | no | yes |
| `manage_custody` | yes | no | yes |

Separation of duties is enforced by the store and the verifier:

- `authored` must be signed by the head version's author.
- A reviewer cannot be any author of the record (or any version author).
- An approver/rejecter cannot be an author or the reviewer of the same
  version. Holding multiple roles does not bypass this.
- One actor cannot sign the same meaning twice on the same version.

### E-signature ceremony

Signature schema `dirgha.lab.eln-signature/1` records:

- `meaning` (`authored`, `reviewed`, `approved`, `rejected`), `role`,
  `actor_id`, `roles`, `reason`, `signed_at`;
- `record_id`, `version`, and `record_hash` equal to the signed version's
  `version_sha256`;
- exactly two distinct, non-empty signing components supplied to the ceremony;
  only domain- and actor-separated SHA-256 digests (`component_sha256[2]`) are
  stored — raw components are never persisted or exported;
- unique `signature_id` and `ceremony_id`, and `signature_sha256` over the
  canonical signature body.

Replay and tamper behavior:

- Re-submitting the same actor/meaning on a version fails
  (`DUPLICATE_SIGNATURE`); signing a non-head version fails (`STALE_VERSION`).
- Copying a signature to another record or version fails verification because
  `record_id`/`record_hash` do not match (`verifyElnSignature`).
- Duplicate `signature_id`/`ceremony_id` or duplicate actor/meaning/version
  inside a snapshot fails verification.
- Altering any signature field, record content, version reason or timestamp
  fails canonical hash verification.
- `verifyElnSignature(signature, record, { components })` can re-derive the
  component digests to check the ceremony inputs against a stored envelope.

### Sample chain-of-custody

Sample schema `dirgha.lab.eln-sample/1` with append-only custody events
(`registered`, `transferred`, `received`, `stored`, `aliquoted`, `consumed`,
`disposed`):

- Each event records `seq`, `type`, `occurred_at`, `actor_id`, `roles`,
  `reason`, `from_custodian`, `to_custodian`, `location`,
  `prev_event_sha256` and `event_sha256`; genesis binds `sample_id` and
  `created_at`.
- Custody transfer requires `manage_custody`; `consumed`/`disposed` closes the
  sample and blocks later transfers (`SAMPLE_CLOSED`).
- `verifyElnSample` recomputes the chain, custodian continuity, location and
  derived status; tampered or truncated chains fail closed.

### Immutable audit trail and export verification

Every store mutation appends a frozen audit event
(`dirgha.lab.eln-audit-event/1`) with `seq`, `ts`, `action`, `actor_id`,
`roles`, `reason`, `target_type`, `target_id`, `details`, `prev_hash` and
`hash`, chained from `ELN_AUDIT_GENESIS_SHA256`.

- `exportElnAudit(events, options)` validates the internal chain and emits
  canonical JSONL plus a `dirgha.lab.audit-export/1` manifest using the
  existing lab-ops export chain.
- `verifyElnAuditExport(jsonl, manifest)` verifies both the outer JSONL chain
  manifest and the inner ELN event hash chain/required fields. Tampered,
  reordered, truncated or consistently re-manifested forged entries fail.
- The export is integrity evidence, not a signature: anchor the manifest hash
  in a separate trusted channel if stronger assurance is needed.

### `.eln` / RO-Crate export and local validator

`buildElnArchive(store, options)` produces a deterministic ZIP archive:

- `mimetype` is the first stored entry with content `application/vnd.eln+zip`;
- `ro-crate-metadata.json` uses `https://w3id.org/ro/crate/1.1/context` and
  describes the root `Dataset`, `File` entities with `contentSize` and
  `sha256`, record/sample entities and `Person` actors;
- `data/records.json`, `data/samples.json`, `data/audit.jsonl` and
  `data/audit-manifest.json` hold the immutable snapshots.

`validateElnArchive(bytes)` is an offline structural validator: it checks ZIP
structure/CRC-32, mimetype first and exact, RO-Crate context/graph/root/File
hashes, referenced entries, embedded record/sample chains, cross-record
signature replay and the audit export. It is not a full JSON-LD/RDF validator.
Unsafe or duplicate ZIP entry names are rejected.

### SDK and CLI

`@dirgha/lab-sdk` re-exports the ELN APIs and adds two JSON CLI commands:

```bash
dirgha-lab-sdk eln validate study.eln
dirgha-lab-sdk audit verify audit.jsonl audit-manifest.json
```

Both exit `0` on valid input, `1` on an invalid archive/export, and `2` on
usage or file errors.

## Tests

Targeted suite: `packages/lab-eln/tests` (records/signatures/roles/custody,
audit export verify, `.eln` export/validation) plus
`packages/lab-sdk/tests/eln-cli.test.ts`.

Covered gates: signature binding/replay/role matrix, audit export tamper
verification, `.eln` structural validity, and tamper rejection across records,
signatures, custody chains, audit exports and archives.

## Limitations / not claimed

- No validation documentation, traceability matrix, SOPs, training, or
  infrastructure qualification.
- No cryptographic signer identity proofing or PKI; signatures bind two
  component digests and record hashes, and actor identity is caller-asserted.
- In-memory store only; no database, locking, concurrency control, backup, or
  multi-tenant persistence.
- No external timestamp anchoring (RFC 3161 / transparency log); add an anchor
  for trusted time.
- No electronic record retention/archival policy enforcement beyond immutable
  snapshots and exports.
- Structural `.eln` validation only; no full JSON-LD/RDF expansion.
