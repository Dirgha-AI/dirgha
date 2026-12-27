# Release dossier (`evidence.release/1`) and offline completeness verifier

<!-- evidence: src/evidence/__tests__/release-dossier.test.ts -->

`evidence.release/1` is a signed release dossier: one canonical envelope that
binds a release to its exact evidence and can be verified offline on another
machine. The profile-driven verifier reports `verified` and `complete` as
separate fields and always reports `legal_conformance: NOT_ASSESSED`.

A valid signature proves integrity and key possession only. It does not prove
legal conformance, certification, factual truth, that a release is safe, or
that a deployed control works. Verification is offline: it makes no network
calls and does not treat the caller-supplied verification time as trusted
time.

## CLI

```bash
dirgha evidence verify <dossier> --profile <profile.json> \
  --trust-store <trust.json> [--now <RFC3339>] [--out <report.json>] [--text]
```

`<dossier>` is either a package directory containing `dossier.json` (annex
paths resolve relative to that directory) or a dossier JSON file (annex paths
resolve relative to its parent directory). `--profile` and `--trust-store` are
required. `--now` sets the verification clock; when omitted the local system
clock is used and the report still records `trustedTime: false`.

Exit codes:

| Exit | Meaning |
|---|---|
| `0` | `verified` and `complete` are both true. |
| `1` | A report was produced, but verification or profile completeness failed. |
| `2` | Malformed, unsupported or missing input (dossier, profile, trust store, verification time). No report is emitted. |

The JSON report (`evidence.release-verification/1`) is the machine truth.
`--text` prints a human-readable summary in which every dynamic value is
escaped (HTML-significant characters and C0/DEL control characters, including
newlines), so a dossier string cannot forge report lines or markup.

The legacy bundle command (`dirgha evidence verify --in <bundle> --key
<public.pem>`) is unchanged.

### Try the committed fixtures

```bash
dirgha evidence verify src/evidence/fixtures/release-dossier/valid \
  --profile src/evidence/fixtures/release-dossier/profile.json \
  --trust-store src/evidence/fixtures/release-dossier/trust-store.json \
  --now 2026-12-26T22:00:00Z
```

The fixture keys are deterministic test-only seeds; the trust store contains
public keys only and carries no production authority. Negative fixtures live
beside `valid/` (`wrong-policy`, `wrong-image`, `missing-clause`,
`unknown-key`, `expired-key`, `tamper-edit`, `tamper-annex`, `tamper-reorder`,
`tamper-truncate`) and each exits `1` with the failing check named in the
report.

## Envelope (`evidence.release/1`)

The envelope is signed with Ed25519 over the RFC 8785 canonical JSON of every
member except `signature`. Unknown members, unsafe paths, malformed digests
and malformed timestamps are rejected as invalid input.

| Field | Content |
|---|---|
| `schema` | `evidence.release/1`. |
| `releaseId` | Non-empty release identifier. |
| `createdAt` | RFC 3339 timestamp; must not be in the future of the verification clock (120 s skew allowance). |
| `subject` | `product`, `version`, `commit` (40-character lowercase hex VCS commit). |
| `source` | `reviewDiff` (`path`, `sha256`, `bytes`, `baseCommit`, `headCommit`; `headCommit` must equal `subject.commit`), `treeDigest`, optional `attestedSourceDigest`. |
| `build` | `provenance` artifact ref, `imageDigest`, optional `builderId`, `reproducible`, `reproducibility` ref. `reproducible: true` requires a `reproducibility` ref. |
| `policy` | `policyId`, `version`, `digest`, `head`, optional `artifact` ref. When `artifact` is present its `sha256` must equal `policy.digest`. |
| `annexes` | Array of `{ id, kind, path, sha256, bytes, mediaType?, description? }`. `kind` is one of `test`, `scan`, `sbom`, `diff`, `provenance`, `policy`, `ledger`, `checkpoint`, `other`. Annex ids must be unique. |
| `approvals` | Array of `{ role, identity, approvedAt, keyId?, note? }`; `role` is one of `author`, `reviewer`, `approver`, `deployer`, `customer`. |
| `deployment` | `environment`, `target`, `deployer { identity, keyId? }`, `deployedAt`, `outcome { status, observedAt, digest, observer? }`. `status` is `SUCCEEDED`, `FAILED`, `ROLLED_BACK` or `PENDING`; `observedAt` must not predate `deployedAt`. |
| `sensitivity` | `classification`, `containsPersonalData`, `containsSecrets`, optional `personalDataBasis`, `manifest[]` of `{ path, classification, sha256 }`. `containsSecrets: true` fails verification; `containsPersonalData: true` requires `personalDataBasis`; the manifest must cover every referenced file (annexes, source/build/policy/chain refs and clause `ref` paths) and match its hash. |
| `customerAcceptance` | `status` (`ACCEPTED`, `PENDING`, `DECLINED`, `NOT_REQUIRED`) plus `acceptedBy`, `acceptedAt`, `reference` for `ACCEPTED`, or `reviewer` and `reason` for `NOT_REQUIRED`. |
| `clauses` | Optional map of clause id to `{ status, ref?, digest?, reviewer?, reason?, scope? }`. `status` is `present`, `unknown` or `not_applicable`. |
| `chain` | `ledger` and `checkpoint` artifact refs. The ledger is canonical JSONL decision receipts; the checkpoint is a signed `dirgha.evidence-checkpoint/1` covering the ledger prefix. |
| `signature` | `{ alg: "Ed25519", kid, value }` (base64url 64-byte signature) or `null` for an unsigned draft. |

All artifact refs and clause `ref` values use safe relative paths inside the
dossier package: no absolute paths, no `..` segments, no backslashes or NUL
bytes, no unpaired UTF-16 surrogates, and no symlinks (a symlinked file or a
symlinked directory anywhere in the path is rejected). Every ref is checked
against the exact file byte length and SHA-256.

## Trust store (`evidence.trust-store/1`)

```json
{
  "schema": "evidence.trust-store/1",
  "keys": [
    {
      "keyId": "release-signer-2026",
      "algorithm": "Ed25519",
      "publicKeyPem": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
      "status": "active",
      "notBefore": "2026-01-01T00:00:00Z",
      "notAfter": "2027-01-01T00:00:00Z"
    }
  ]
}
```

Keys are provisioned out of band; the dossier never embeds a public key. The
trust store accepts public key PEMs only (`BEGIN PUBLIC KEY`); a private key
PEM is rejected as invalid input. A
key is valid at the verification time when its status is `active`, `now` is
before `revokedAt` (if present), `now >= notBefore` (if present) and `now <
notAfter` (if present). Unknown keys fail closed (`unknown key`); revoked,
not-yet-valid and expired keys fail with `key_revoked`, `key_not_yet_valid`
and `key_expired`. A cryptographically valid signature under an expired key is
still reported as `signature.dossier: PASS`, with `trust.key: FAIL` naming the
key problem.

## Profile (`evidence.release-profile/1`)

```json
{
  "schema": "evidence.release-profile/1",
  "profileId": "pilot-release-baseline",
  "version": "1",
  "required": {
    "clauses": ["source.review_diff", "build.image_digest", "policy.digest", "approver"],
    "artifacts": ["tests", "scan", "sbom"]
  },
  "expected": {
    "policyDigest": "sha256:...",
    "policyHead": "sha256:...",
    "imageDigest": "sha256:...",
    "sourceCommit": "<40-hex>",
    "treeDigest": "sha256:..."
  }
}
```

`required.clauses` and `required.artifacts` are the profile's required
entries. `expected` optionally pins the policy digest/head, image digest,
source commit and tree digest; a mismatch fails verification even when the
dossier is validly signed (a different policy or image is a different
release).

Built-in clause ids:

| Clause id | Satisfied when |
|---|---|
| `source.review_diff` | `source.reviewDiff` verifies and `headCommit == subject.commit`. |
| `source.tree_digest` | `source.treeDigest` is present. |
| `source.attested_digest` | `source.attestedSourceDigest` is present. |
| `build.provenance` | `build.provenance` verifies. |
| `build.image_digest` | `build.imageDigest` is present. |
| `policy.digest` / `policy.head` | The policy digest / head is present. |
| `approver` | At least one approval has `role: "approver"`. |
| `deployment.identity` | `deployment.deployer.identity` is present. |
| `deployment.outcome` | Outcome is `SUCCEEDED` and observed at or after deployment. `PENDING` is reported as `unknown`; `FAILED`/`ROLLED_BACK` as `missing`. |
| `sensitivity.manifest` | The sensitivity manifest verifies. |
| `customer.acceptance` | `ACCEPTED` with `acceptedBy`, `acceptedAt` and `reference`; `PENDING` is `unknown`, `DECLINED` is `missing`, `NOT_REQUIRED` is `not_applicable` only with `reviewer` and `reason`. |
| `chain.checkpoint` | The ledger and signed checkpoint verify. |
| `annex.<id>` | The named annex is present and verified. |

A required clause is evaluated as follows:

- An explicit `clauses[id]` declaration wins. `not_applicable` requires a
  named `reviewer` and `reason` and is reported separately without blocking
  completeness. `unknown` requires a `reason` and is reported separately; it
  blocks completeness. `present` requires a verified `ref` (annex id or safe
  relative path, optionally with a matching `digest`) or a satisfied built-in
  field; a bare `digest` without a `ref` does not satisfy a custom clause.
  Clause `ref` values are validated as safe relative paths at parse time.
- Without a declaration, the built-in resolver decides. An absent entry is
  reported as `missing`; it never silently waives itself.

## Verification report (`evidence.release-verification/1`)

The report separates:

- `verified`: every `integrity` check passed — schema, signature, trusted key
  validity, time skew, annex/ref hashes and lengths, policy artifact binding,
  source commit binding, sensitivity manifest, ledger/checkpoint chain and
  receipt signatures, and profile `expected` bindings.
- `complete`: `verified` is true and every required clause is satisfied or
  validly `not_applicable`, every required artifact is present, and no
  required clause is `missing` or `unknown`.
- `clauses`: `required`, `satisfied`, `missing`, `unknown` and
  `not_applicable` lists, kept separate.
- `artifacts`: `required`, `present` and `missing` lists.
- `checks`: every check with `id`, `category` (`integrity` or `completeness`),
  `result` (`PASS`, `FAIL`, `WARN`) and `detail`. `chain.checkpoint` reports
  the checkpoint's own covered count (`checkpoint covers N of M ledger
  receipt(s)`); a ledger longer than the covered prefix adds a
  `chain.checkpoint_suffix` WARN because the suffix is not covered by the
  checkpoint.
- `errors` and `warnings`: flattened `id: detail` strings.
- `legal_conformance`: always `NOT_ASSESSED`.
- `trustedTime`: always `false`.
- `dossier.releaseDigest`: `sha256:<hex>` over the canonical dossier without
  `signature`. Two releases differing only in policy, deployer or a protected
  file have different digests; identical replay produces the same digest and
  report.
- `limitations`: the boundary of what offline verification establishes.

## Negative cases covered by tests

`src/evidence/__tests__/release-dossier.test.ts` and
`src/cli/subcommands/__tests__/evidence-release.test.ts` cover: wrong policy
(validly signed, profile expectation mismatch), wrong image, missing clause
(verified but incomplete), missing artifact, unknown key, expired key,
revoked key, not-yet-valid key, tampered dossier field, tampered annex byte,
reordered ledger lines, truncated ledger, tampered ledger receipt signature,
policy artifact/digest mismatch, review-diff commit mismatch, missing
reproducibility evidence, secrets/personal-data sensitivity failures,
incomplete sensitivity manifest, symlinked annex, unsafe paths, duplicate
annex ids, malformed dossier/profile/trust-store input, and report-text
escaping.

## Boundaries and follow-ups

- **G2 (implemented in `docs/evidence-authority.md`):** human/role/key/
  authority lifecycle, revocation and historical trust, rotation overlap,
  valid-at policy and four-eyes rules. This slice checks key validity at the
  caller-supplied verification time and binds approver/deployer identities as
  signed fields; the G2 authority layer adds the out-of-band authority policy,
  pinned root, role/authority grants and historical key-state verification.
- **G3:** deployed-instance/rollback/kill receipts and a signed externally
  anchored head are implemented in `docs/evidence-trace-safety-g3.md`
  (`evidence.deployment/1`, `evidence.rollback/1`, `evidence.anchor/1` and the
  `--anchor`, `--deployment`, `--rollback` flags). Without an anchor the
  report records `truncationResistant: false`; a standalone checkpoint is not
  truncation-resistant.
- No legal conformance, certification, CE marking, WORM storage or trusted
  time is claimed or implied.
