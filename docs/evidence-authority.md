# Authority, roles, key lifecycle and historical trust (`evidence.authority-policy/1`)

<!-- evidence: src/evidence/__tests__/authority.test.ts -->

G2 adds an authority layer on top of the `evidence.release/1` release dossier:
roles and authority grants bound to a workload identity, a customer role and
a valid-at time; a root of trust pinned independently of the payload; and a
key lifecycle with epochs, rotation overlap, revocation and historical trust.

A valid signature proves integrity and key possession only. Authorization
additionally requires a matching grant in an out-of-band authority policy
whose root key the verifier pins. `legal_conformance` is always
`NOT_ASSESSED`; verification is offline and the caller-supplied clock is not
trusted time.

## Root of trust

The `evidence.authority-policy/1` document is provisioned out of band and
signed by a root key. It carries only the root key id and fingerprint, never
root key material, so a policy cannot attest its own root. The verifier is
given the root public key PEM (and optionally a pinned key id or fingerprint)
separately from the dossier and the policy:

- the policy root fingerprint must match the pinned root public key;
- the policy signature must verify under the pinned root key;
- the root key must not be reused as an operational signing key;
- replacing the policy with an attacker-rooted policy fails both the
  fingerprint and signature checks.

## Roles and authority grants

Roles: `author`, `reviewer`, `approver`, `deployer`, `customer` and
`issue_authority`.

Each role definition lists the allowed customer roles and workload
identities, whether the role requires a signing key bound to the authority,
and any `distinctFrom` roles for four-eyes separation.

Each authority grant binds:

- `subject` — the human identity;
- `workloadIdentity` — the workload through which the subject acts;
- `customerRole` — the customer role the subject holds;
- `roles` — the roles the grant authorizes;
- `keyIds` — the keys bound to this authority (a key belongs to one grant);
- `validFrom` / `validUntil` / `status` / `revokedAt` — the valid-at window.

A holder is not a scoped authorizer merely because the key is valid: the key
must be bound to the grant, the grant must authorize the role at the signing
time, and the workload identity and customer role must be allowed for that
role. A valid key used for another subject fails with
`key_not_bound_to_authority`; a subject acting outside their role fails with
`role_mismatch`.

Four-eyes is configured per role with `distinctFrom` (for example
`approver.distinctFrom: ["author"]`). When the same subject holds both roles
in one dossier, verification fails with `separation.approver.author`. When
either side of a `distinctFrom` pair has no approval in the dossier, the
separation check is reported as `WARN` (not evaluated) rather than `PASS`.

## Key lifecycle and historical trust

Each key record carries `keyId`, `epoch`, `algorithm`, `publicKeyPem`,
`status`, `notBefore`, optional `notAfter`, optional `revokedAt` /
`revocationReason`, and optional `rotatedFrom` / `rotatedTo` links. Rotation
links must be reciprocal and strictly increase the epoch; overlapping
validity windows are allowed so old and new keys both verify during the
overlap.

Key state at a signing time T:

- `T < notBefore` → `key_not_yet_valid`;
- `notAfter != null && T >= notAfter` → `key_expired`;
- `revokedAt != null && T >= revokedAt` → `key_revoked`;
- `status: "revoked"` with no `revokedAt` → `key_revoked` for all times;
- otherwise valid.

A key revoked with `revokedAt` remains valid for signatures made before
`revokedAt` (historical trust); a revoked key with no timestamp never
authenticates old material. Verification checks each signature against the
key state at its signing time — dossier `createdAt`, checkpoint `createdAt`,
canonical ledger receipt `issuedAt`, deployment receipt `startedAt`,
rollback receipt `requestedAt`, anchor `issuedAt`, approval `approvedAt` or
attestation `issuedAt` — and reports the state at the verification clock
separately. A key that is expired or revoked at verification time but was
valid at signing time produces a `WARN`, not a silent acceptance or a retry
with another key. Verification never retries a failed key id against another
key bound to the same authority.

## Attestations (`evidence.authority-attestation/1`)

A signed statement binding a subject, role, workload identity, customer role,
payload digest (`subjectDigest`), signing time (`issuedAt`) and key id
(`signature.kid`). The signature covers the RFC 8785 canonical JSON of every
member except `signature`.

## Release dossier authority

`verifyReleaseAuthority` checks a dossier's signature, signer binding,
approvals and deployment deployer against the authority policy:

- the dossier signing key must be a policy key valid at `dossier.createdAt`
  and bound to an authority grant with a release-authority role (`author` or
  `issue_authority`) valid at that time;
- every approval must match a grant authorizing its role at `approvedAt`,
  with the grant's workload identity and customer role allowed for the role;
- a role with `requiresSignature: true` must name a key bound to the grant
  and valid at `approvedAt`;
- the deployment deployer is evaluated as role `deployer` at `deployedAt`;
- configured `distinctFrom` rules are checked across approvals.

`verifyReleaseWithAuthority` combines the G1 release verifier with the G2
authority verifier. The authority policy supplies the trust store and a
historical key-validity resolver, so dossier (`createdAt`), checkpoint
(`createdAt`), canonical ledger receipt (`issuedAt`), deployment receipt
(`startedAt`), rollback receipt (`requestedAt`) and anchor (`issuedAt`)
signatures are checked at their signing times rather than only at the
verification clock; a key that is expired or revoked at verification time but
was valid at signing time is reported as a `WARN`. `verified` requires both
release integrity and authority verification; `complete` requires both
release completeness and authority verification.

## CLI

```bash
# Verify an attestation against a pinned policy and root
dirgha evidence authority verify \
  src/evidence/fixtures/authority/attestations/valid-approver.json \
  --policy src/evidence/fixtures/authority/authority-policy.json \
  --root src/evidence/fixtures/authority/root-public.pem \
  --now 2026-12-26T22:00:00Z \
  --subject-digest <sha256:...>

# Verify only the authority bindings of a release dossier
dirgha evidence authority verify-dossier \
  src/evidence/fixtures/authority/dossiers/valid \
  --policy src/evidence/fixtures/authority/authority-policy.json \
  --root src/evidence/fixtures/authority/root-public.pem \
  --now 2026-12-26T22:00:00Z

# Verify a release dossier end to end with the authority layer
dirgha evidence verify src/evidence/fixtures/authority/dossiers/valid \
  --profile src/evidence/fixtures/authority/profile.json \
  --authority-policy src/evidence/fixtures/authority/authority-policy.json \
  --authority-root src/evidence/fixtures/authority/root-public.pem \
  --now 2026-12-26T22:00:00Z
```

Exit codes: `0` verified (and complete for release verification), `1`
verification failure, `2` malformed, unsupported or missing input. In
authority mode the authority policy supplies the trust store and key
lifecycle, so `--trust-store` is not combined with `--authority-policy`.

The JSON report (`evidence.authority-verification/1` or
`evidence.release-authority-verification/1`) is the machine truth. `--text`
escapes every dynamic value (HTML-significant characters and C0/DEL control
characters) so a policy or attestation string cannot forge report lines.

## Report fields

- `verified`: every integrity, lifecycle, authority and separation check
  passed.
- `policy`: `policyId`, `version`, `policyDigest`, `rootKeyId`,
  `rootFingerprint`.
- `checks`: each check with `id`, `category` (`integrity`, `authority`,
  `lifecycle`, `separation`), `result` (`PASS`, `FAIL`, `WARN`) and `detail`.
- `approvals` / `attestation`: per-record authorization result, matched
  authority id, workload identity, customer role, reason and key/grant state
  at signing and verification.
- `keys`: key lifecycle summary with epoch, rotation links, revocation and
  state at verification.
- `legal_conformance`: always `NOT_ASSESSED`.
- `trustedTime`: always `false`.
- `errors`, `warnings`, `limitations`.

## Negative cases covered by tests

`src/evidence/__tests__/authority.test.ts` and
`src/cli/subcommands/__tests__/evidence-authority.test.ts` cover: expired,
revoked, revoked-without-timestamp and not-yet-valid keys; rotation overlap
and rotation-chain validation; historical verification after rotation,
expiry and revocation; role mismatch (a deployment operator signing a
clinical approval); wrong authority subject; unknown subject; unknown key;
workload-identity and customer-role mismatch; missing required signature;
four-eyes violation; unevaluated four-eyes separation reported as `WARN`;
expired and revoked grants; historical grant revocation; revoked-with-
`revokedAt` keys valid before revocation; historical G3 deployment,
rollback and anchor receipts verified at signing time; unbound dossier
signer; dossier signer bound only to a non-release-authority grant;
deployer role mismatch; tampered and unsigned policies, attestations and
dossiers; attacker-root policy replacement; root key reused as an
operational key; wrong root key id pin; policy validity windows; future
timestamps; subject-digest mismatch; and malformed policy/attestation input.

## Boundaries and follow-ups

- This slice defines the policy format and an offline test adapter for
  company-role/IdP bindings; it is not a production IdP integration. A real
  deployment still needs the customer's IdP, named authorities and
  multi-party sign-off procedure.
- No legal conformance, certification, CE marking, WORM storage or trusted
  time is claimed or implied.
- G3 (deployed-instance/rollback/kill receipt and externally anchored head)
  has its own verifier and CLI commands; in combined authority mode the
  supplied G3 inputs are verified with the same signing-time key-validity
  resolver as the dossier and checkpoint.
