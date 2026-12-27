# Trace-Safety G3 — deployed-instance, rollback/kill receipts and signed externally anchored head

<!-- evidence: src/evidence/__tests__/deployment-receipt.test.ts -->

G3 binds the exact release digest from an `evidence.release/1` dossier to the
customer environment and the observed outcome, and adds a separately supplied
external anchor for the chain head. It builds on the G1 release dossier and
offline verifier (`docs/evidence-release-dossier.md`) without changing the
`evidence.release/1` envelope.

Three signed envelopes are added in `src/evidence/deployment-receipt.ts`:

| Schema | Purpose |
|---|---|
| `evidence.deployment/1` | Deployed-instance receipt: binds the exact release digest to the environment, configuration digest, instance id and endpoint identifiers, plus the observed deployment result (`SUCCEEDED`, `FAILED` or `PENDING`). |
| `evidence.rollback/1` | Rollback / kill (safe-stop) receipt: an observed rollback or safe-stop result linked to the same release and optionally to the deployment receipt it responds to. |
| `evidence.anchor/1` | Signed external anchor of the chain checkpoint head (count, head/chain digests, checkpoint digest) and release digest, supplied separately from the mutable dossier package. |

Every envelope is Ed25519-signed over the RFC 8785 canonical JSON of every
member except `signature` and verified offline against an out-of-band
`evidence.trust-store/1` trust store with key validity at the caller-supplied
verification time.

A valid signature proves integrity and key possession only. It does not prove
legal conformance, certification, factual truth, that a deployed control
works, that the signer was authorized for the role, or independently trusted
time. `legal_conformance` is always `NOT_ASSESSED` and `trustedTime` is always
`false`. Verification makes no network calls.

## CLI

```bash
dirgha evidence verify <dossier> --profile <profile.json> \
  --trust-store <trust.json> \
  [--anchor <anchor.json>] [--max-anchor-age-ms <ms>] \
  [--deployment <receipt.json>] [--rollback <receipt.json>] \
  [--now <RFC3339>] [--out <report.json>] [--text]
```

- `--anchor <anchor.json>` verifies an `evidence.anchor/1` external anchor
  against the dossier's chain checkpoint and release digest. Without an
  anchor the report records `truncationResistant: false` and a
  `anchor.absent` warning: a standalone checkpoint is not truncation-resistant.
- `--max-anchor-age-ms <ms>` fails an anchor older than the given age
  relative to the verification clock (`anchor.stale`).
- `--deployment <receipt.json>` verifies an `evidence.deployment/1` receipt
  against the dossier's release digest and pins its environment to
  `dossier.deployment.environment` when the dossier declares a deployment.
- `--rollback <receipt.json>` verifies an `evidence.rollback/1` rollback or
  safe-stop receipt against the dossier's release digest. When a deployment
  receipt is also supplied, the rollback receipt's instance id and environment
  are pinned to that deployment receipt's instance (and its
  `deploymentReceiptDigest`, when present, must match the deployment receipt
  digest); when only the dossier is supplied, the environment is pinned to
  `dossier.deployment.environment` when present.

Exit codes are unchanged: `0` when `verified` and `complete` are both true,
`1` when a report was produced but verification or completeness failed, `2`
for malformed, unsupported or missing input (including a malformed G3
envelope). The JSON report (`evidence.release-verification/1`) is the machine
truth; `--text` prints an escaped summary that includes truncation resistance
and the anchor, deployment and rollback summaries.

### Try the committed fixtures

```bash
dirgha evidence verify src/evidence/fixtures/trace-safety-g3/valid \
  --profile src/evidence/fixtures/trace-safety-g3/profile.json \
  --trust-store src/evidence/fixtures/trace-safety-g3/trust-store.json \
  --anchor src/evidence/fixtures/trace-safety-g3/artifacts/anchor.valid.json \
  --deployment src/evidence/fixtures/trace-safety-g3/artifacts/deployment.valid.json \
  --rollback src/evidence/fixtures/trace-safety-g3/artifacts/rollback.valid.json \
  --now 2026-12-26T22:00:00Z
```

The fixture keys are deterministic test-only seeds; the trust store contains
public keys only and carries no production authority. The anchor is signed by
a distinct `anchor-authority-2026` key to show the external anchor trust
domain is separate from the release signer. Negative artifacts live under
`artifacts/` (`anchor.mismatch.json`, `anchor.stale.json`,
`anchor.tampered.json`, `anchor.trusted-time.json`, `anchor.wrong-release.json`,
`deployment.wrong-digest.json`, `deployment.tampered.json`,
`deployment.failed.json`, `deployment.pending.json`,
`rollback.not-observed.json`, `rollback.failed.json`,
`rollback.tampered.json`, `rollback.wrong-digest.json`,
`rollback.wrong-deployment-link.json`, `rollback.wrong-instance.json`,
`deployment.wrong-environment.json`, `deployment.keyid-mismatch.json`,
`anchor.keyid-mismatch.json`, ...), and `truncated/` is a package
whose ledger and checkpoint were both cut to one receipt and re-signed while
the original external anchor still covers two.

## Deployed-instance receipt (`evidence.deployment/1`)

| Field | Content |
|---|---|
| `schema` | `evidence.deployment/1`. |
| `receiptId` | Non-empty receipt identifier. |
| `release` | `{ releaseId, releaseDigest }`; `releaseDigest` is the `sha256:<64 hex>` digest of the release dossier without its signature. |
| `instance` | `{ instanceId, environment, configDigest, endpoints[], region? }`. `instanceId` is required and non-empty; `configDigest` is a `sha256:<64 hex>` digest; `endpoints` is a non-empty array of unique endpoint identifiers. |
| `deployer` | `{ identity, keyId? }`. |
| `startedAt` | RFC 3339 deployment start time. |
| `result` | `{ status, observedAt, digest, observer { identity, keyId? }, detail? }`. `status` is `SUCCEEDED`, `FAILED` or `PENDING`; `observedAt` is an RFC 3339 timestamp for `SUCCEEDED`/`FAILED` and `null` for `PENDING`; `digest` is a `sha256:<64 hex>` digest of the observed result payload. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null` for an unsigned draft. |

Verification checks the signature under a trusted key valid at the
verification time, the release digest and release id against the dossier, the
instance id, environment, config digest and endpoint list, that `startedAt`
and `observedAt` are not in the future beyond the skew allowance (default
120 s), and that `observedAt` is at or after `startedAt`.

Instance-field pinning is explicit. In dossier verification the receipt's
environment is pinned to `dossier.deployment.environment` when the dossier
declares a deployment; a disagreement fails `deployment.environment`. The
standalone verifier pins `expectedInstanceId`, `expectedEnvironment` and
`expectedConfigDigest` when the caller supplies them. When no expected value
is supplied, the check passes with a detail that says the signed value and
that no expected value was supplied to pin against — it never claims a
binding that was not checked. Declared actor `keyId`s (`deployer.keyId`,
`result.observer.keyId`) are compared with `signature.kid`; a mismatch is a
`deployment.actor_keys` warning, not a failure.

The observed-result predicate is separate from integrity:

- `observed` is true when `status` is `SUCCEEDED` or `FAILED` and `observedAt`
  is at or after `startedAt`. `PENDING` is reported as not observed.
- `deployed` is true only when the receipt verifies and the observed result is
  `SUCCEEDED`. A `FAILED` receipt verifies as authentic evidence of failure
  but never reports `deployed: true`.

## Rollback / kill receipt (`evidence.rollback/1`)

| Field | Content |
|---|---|
| `schema` | `evidence.rollback/1`. |
| `receiptId` | Non-empty receipt identifier. |
| `action` | `rollback` or `safe-stop` (the kill/stop action). |
| `release` | `{ releaseId, releaseDigest }` linked to the same release. |
| `instance` | `{ instanceId, environment, endpoints[]? }`. |
| `deploymentReceiptDigest` | Optional `sha256:<64 hex>` digest of the deployment receipt this action responds to. |
| `requestedBy` | `{ identity, keyId? }`. |
| `requestedAt` | RFC 3339 request time. |
| `result` | Same shape as the deployment result: `status`, `observedAt`, `digest`, `observer`, optional `detail`. |
| `restoredTo` | Required for `action: "rollback"` and forbidden for `safe-stop`: `{ releaseId?, releaseDigest?, version? }` naming what was restored. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null`. |

The observed successful rollback/safe-stop predicate is:

- `observed`: `status` is `SUCCEEDED` or `FAILED`, `observedAt` is present and
  at or after `requestedAt`. `PENDING` is not observed.
- `succeeded`: the receipt verifies, `observed` is true and `status` is
  `SUCCEEDED`. A `FAILED` rollback is observed but not succeeded.

When a deployment receipt is supplied alongside the rollback receipt, a
`deploymentReceiptDigest` that disagrees with the deployment receipt digest
fails `rollback.deployment_link`; a rollback receipt without a link adds a
warning. The rollback receipt's instance id and environment are pinned to the
supplied deployment receipt's instance, so a rollback receipt for a different
instance or environment fails `rollback.instance_id`/`rollback.environment`
and does not satisfy `rollback.observed` or `complete: true`. When only the
dossier is supplied, the environment is pinned to
`dossier.deployment.environment` when present; without an expected value the
check reports the signed value and says no expected value was supplied to pin
against. Declared actor `keyId`s (`requestedBy.keyId`,
`result.observer.keyId`) are compared with `signature.kid`; a mismatch is a
`rollback.actor_keys` warning. The rollback receipt is a separate signed
envelope: it never mutates the dossier, the ledger or the checkpoint, so prior
receipts are preserved.

## Signed externally anchored head (`evidence.anchor/1`)

| Field | Content |
|---|---|
| `schema` | `evidence.anchor/1`. |
| `anchorId` | Non-empty anchor identifier. |
| `location` | Non-empty identifier of the external location or mechanism holding the anchor (for example a customer-controlled store or external log). |
| `release` | `{ releaseId, releaseDigest }` of the anchored release. |
| `checkpoint` | `{ count, headDigest, chainDigest, createdAt, checkpointDigest }`; `checkpointDigest` is the `sha256:<64 hex>` digest over the RFC 8785 canonical JSON of the signed checkpoint object. |
| `issuedAt` | RFC 3339 anchor issue time. |
| `timeSource` | `{ id, kind, trusted }`; `kind` is `local-clock`, `external-log`, `rfc3161` or `eidas-qualified`. |
| `signer` | `{ identity, keyId? }`. |
| `signature` | `{ alg: "Ed25519", kid, value }` or `null`. |

The anchor is supplied separately from the dossier package. When the anchor
file resolves inside the dossier package directory, `anchor.detached` fails:
an anchor stored with the mutable package files is not detached. The check
resolves real paths when the files exist, so a symlink outside the package
pointing at a file inside it also fails. When `anchorPath` and `dossierDir`
are not both supplied, `anchor.detached` is a warning (not a pass): the report
does not assert a detachment it did not check. The anchor is verified for:

- **Signature and key validity** under the trust store at the verification
  time. Declared `signer.keyId` is compared with `signature.kid`; a mismatch
  is an `anchor.actor_keys` warning.
- **Release binding**: `anchor.release.releaseDigest` and `releaseId` match
  the dossier.
- **Checkpoint binding**: `count`, `headDigest`, `chainDigest`, `createdAt`
  and `checkpointDigest` match the dossier's signed checkpoint object.
- **Truncation**: the ledger has at least `anchor.checkpoint.count` receipts
  and the covered prefix reproduces the anchor's head and chain digests.
  A ledger and checkpoint that were truncated and re-signed together still
  fail against the external anchor (`anchor.checkpoint_binding` and
  `anchor.truncation`), and the report is `verified: false`, `complete: false`.
- **Freshness**: `anchor.issuedAt` must not predate the checkpoint's
  `createdAt`; an optional `maxAnchorAgeMs` freshness window can be supplied
  by the caller (or `--max-anchor-age-ms` on the CLI). Either failure is
  reported as `stale anchor`. When the checkpoint `createdAt` is unavailable
  or not a valid RFC 3339 timestamp, the stale detail notes that the
  checkpoint comparison was skipped.
- **Clock skew**: `anchor.issuedAt` must not be in the future of the
  verification clock beyond the skew allowance.
- **Trusted time**: `trustedTime` stays `false`. An anchor that claims
  `timeSource.trusted: true` or a qualified kind (`rfc3161`,
  `eidas-qualified`) fails closed at `anchor.time_source` because this offline
  verifier cannot verify a qualified timestamp; a local-clock or external-log
  source is recorded as not independently trusted time.

`truncationResistant` is true only when a verified anchor is supplied and
bound to the checkpoint, release digest and ledger. Without an anchor the
report records `truncationResistant: false` and warns `anchor.absent`.

## Verification report additions

The `evidence.release-verification/1` report adds:

- `truncationResistant`: boolean, true only for a verified bound anchor.
- `anchor`: `{ supplied, verified, anchorId?, location?, issuedAt?,
  coversCount?, trustedTime: false }`.
- `deployment?`: `{ receiptId, verified, observed, deployed, status,
  instanceId, environment, configDigest, endpoints, releaseDigest }` when a
  deployment receipt is supplied.
- `rollback?`: `{ receiptId, action, verified, observed, succeeded, status,
  instanceId, environment, releaseDigest }` when a rollback receipt is
  supplied.

`verified` remains integrity-only (any `integrity` check failure, including
anchor, deployment or rollback signature, binding, instance/environment pin,
truncation, staleness or time-source failures). `complete` requires `verified`
and no `completeness` check failure: missing/unknown required clauses, missing
required artifacts, and G3 predicate failures (a `PENDING` or `FAILED`
deployment result, or an unobserved/failed rollback or safe-stop). Actor
`keyId` mismatches are warnings and do not change `verified` or `complete`.

New built-in clause ids:

| Clause id | Satisfied when |
|---|---|
| `chain.anchor` | An external anchor is supplied, verifies, binds the checkpoint and release digest, is fresh and the ledger is not truncated against it. |
| `deployment.instance` | A deployed-instance receipt is supplied and verifies (signature, key, release digest, instance id, environment, config digest, endpoints, time), including the dossier environment pin when `dossier.deployment` is present. |
| `deployment.observed` | The deployment receipt verifies and its observed result is `SUCCEEDED`. `PENDING` is reported as `unknown`; `FAILED` as `missing`. |
| `rollback.observed` | A rollback or safe-stop receipt verifies (including the instance/environment pins against the supplied deployment receipt or dossier environment) and its observed result is `SUCCEEDED`. `PENDING` is reported as `unknown`; `FAILED` as `missing`. |

## Standalone library verification

`src/evidence/index.ts` exports the envelopes, parsers, create/sign helpers,
digests and standalone verifiers:

- `verifyDeploymentReceipt(receipt, { trustStore, expectedReleaseDigest,
  expectedReleaseId?, expectedInstanceId?, expectedEnvironment?,
  expectedConfigDigest?, now?, maxFutureSkewMs? })` →
  `evidence.deployment-verification/1` with `verified`, `observed`,
  `deployed`, `legal_conformance: NOT_ASSESSED`, `trustedTime: false`. The
  `expected*` fields pin the signed instance fields when supplied; without
  them the check detail says no expected value was supplied to pin against.
- `verifyRollbackReceipt(receipt, { trustStore, expectedReleaseDigest,
  expectedReleaseId?, expectedInstanceId?, expectedEnvironment?,
  expectedDeploymentReceiptDigest?, now?, maxFutureSkewMs? })` →
  `evidence.rollback-verification/1` with `verified`, `observed`,
  `succeeded`.
- `verifyEvidenceAnchor(anchor, { trustStore, checkpoint, ledgerReceipts?,
  expectedReleaseDigest, expectedReleaseId?, now?, maxFutureSkewMs?,
  maxAnchorAgeMs?, anchorPath?, dossierDir? })` →
  `evidence.anchor-verification/1` with `verified`, `truncationResistant`;
  the checkpoint's own signature is also checked when present, and
  `detached` is a warning when `anchorPath`/`dossierDir` are not both
  supplied.

## Negative cases covered by tests

`src/evidence/__tests__/deployment-receipt.test.ts` and
`src/cli/subcommands/__tests__/evidence-g3.test.ts` cover: wrong release
digest on deployment, rollback and anchor; missing or empty instance id;
missing endpoints; rollback not observed (`PENDING`) and failed rollback;
`PENDING` and `FAILED` deployment results; `observedAt` predating
`startedAt`/`requestedAt`; anchor mismatch on head, checkpoint digest and
release; tampered deployment, rollback, anchor and checkpoint file; stale
anchor predating the checkpoint and older than `maxAnchorAgeMs`; future-dated
anchor; a standalone-valid chain truncated against the external anchor (both
re-signed-together and G1 `tamper-truncate`); claimed trusted time failing
closed with `trustedTime: false`; anchor stored inside the dossier package
and an anchor symlinked from outside the package to a file inside it; anchor
detachment unchecked (warning, not pass); unknown and expired keys; rollback
deployment-link mismatch and missing link; a rollback receipt for a different
instance or environment (against the deployment receipt and against the
dossier environment); a deployment receipt for a different environment than
the dossier; declared actor `keyId` mismatches (warning); missing checkpoint
and skipped stale comparison details; `--max-anchor-age-ms` freshness and
invalid values; missing anchor not called truncation-resistant; malformed
envelopes and options; and report-text escaping.

## Boundaries and follow-ups

- **No legal conformance or certification.** `legal_conformance` stays
  `NOT_ASSESSED`; a receipt or anchor is evidence for customer-owned controls,
  not a legal attestation.
- **No trusted time.** Verification time is caller-supplied or the local
  system clock. A real trusted time source (for example a verified RFC 3161
  token) is not implemented; a claimed qualified source fails closed and
  `trustedTime` remains `false`.
- **No authority/role/key lifecycle (G2).** The receipts bind signer
  identities and key ids as signed fields, compare declared actor key ids
  with `signature.kid` (a mismatch is a warning) and check key validity at the
  verification time; they do not prove the signer was authorized for the
  deployer, rollback or anchor role.
- **No network calls or WORM claim.** The anchor is checked as a supplied
  file; the verifier does not fetch it from an external log or prove that the
  external location is immutable.
- **FDE adapters.** Selecting a real CI/CD, Kubernetes, on-prem or agent
  install/stop endpoint and capturing its actual result is deployment-specific
  FDE work; the standalone unit tests make no network calls.
