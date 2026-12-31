# ADR 0005: Every consequential action leaves a signed, offline-verifiable receipt

- Status: accepted
- Date: 31 December 2026
- Scope: receipts, evidence ledger, review and merge decisions, module outcomes
- Related: `src/receipts/`, `src/receipts/kinds.ts`, `src/pr/receipt.ts`

## Context

Several modules had grown their own audit records: guard decisions, spend
receipts, mail sends, task executions, review artifacts. Each had a different
shape, and none could be checked without the software that wrote it. An
auditor (or a customer, or a future maintainer) needs one format that proves
what happened without trusting the process that produced it.

## Decision

1. **One canonical envelope: `dirgha.receipt/v1`.** A receipt carries `kind`,
   `key_id`, `algorithm`, `payload`, `payload_sha256`, `issued_at`, `nonce` and
   an Ed25519 `signature`. Payloads are canonicalised (JCS) before hashing, so
   identical inputs give identical digests.
2. **Kinds are open, but bound.** `kind` is open (`^[a-z][a-z0-9._-]*$`) so a
   module can add its own; every kind the tree emits is registered in
   `src/receipts/kinds.ts` with the payload marker it must carry. A registered
   kind whose payload lacks its marker fails verification with
   `kind_payload_mismatch`.
3. **Signatures verify offline.** `dirgha receipt verify` and the shared
   verifier check schema, payload digest, Ed25519 signature (against a pinned
   key or trust store) and chain links without a network call or a server.
4. **Evidence is a projection over receipts.** The local evidence ledger holds
   the hash-chained receipts; `dirgha evidence export` and
   `dirgha evidence verify` produce and check a bundle. Reviews and merge
   decisions (`pr.review`, `pr.merge.decision`, `pr.dossier`) bind a review
   artifact to the exact PR head SHA.
5. **Signing keys are explicit.** The default signer is the workspace audit
   key (`getOrCreateAuditKeyPair`), identified by `dirgha-cli:<pubkey16>`;
   callers may pass their own `--key` and `--key-id`. A receipt never carries a
   private key.

## Consequences

- Any module can emit evidence without a schema change, and the verifier
  rejects mismatched kind/payload pairs.
- Verification is a local operation; tampering with a payload, a signature or
  a chain link is detected offline.
- Adding a receipt kind means adding a registry entry, a producer and a test;
  the registry test fails when a kind has no producer.
- Receipts are only as trustworthy as the key they were signed with: pin the
  public key out of band (see the [key custody runbook](../security/KEY-CUSTODY.md)).
