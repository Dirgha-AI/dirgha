# Arniko W2 FINAL rulings — metadata-only fetch and retention (recommendations)

<!-- evidence: src/__tests__/arniko-w2-final-rulings.test.ts -->

**Status:** recommendations for a Captain and owner ruling; no ruling is enacted by this document.
**Date:** 31 December 2026. **Scope:** the two open W2 FINAL protocol questions recorded in
`reports/SANC-748.md` (FINAL frame-metadata fetch before `FINAL_OPENED`, and rights/retention terms).

The first question is a protocol interpretation; the second is a legal/policy gate (D6) that
only the owner can decide. Kimi K3.1 Pro was asked for a decision-ready answer on both questions
(River thread `a0ec5003-cd57-4f13-bd12-9b9355c88cd0`); this document records its recommendations
alongside the protocol facts from SANC-748. Kimi could not read the SANC-748 report or handoff, so
its answer rests on the facts in the question; check those facts against the current report before
ruling.

## R1 — FINAL repository metadata-only fetch before `FINAL_OPENED`

**Question.** Protocol section 2 requires tree SHAs, dedup, rights and contamination screens frozen
before FINAL evidence access, and the manifest schema requires `tree_sha`, `snapshot_sha256` and
`dedup` for all 1,118 rows including the 556 FINAL rows. The current brief forbids touching FINAL
data pre-seal, so those rows stay `PENDING_FINAL_OPENED` (556 tree errors and 556 dedup errors).
May the custodian fetch FINAL repository metadata only before `FINAL_OPENED`?

**Recommendation (Kimi).** Allow pre-open access only to allowlisted, provider-returned metadata;
defer every operation that needs FINAL bytes until `FINAL_OPENED` or independent blinded processing.

- **Allowed, metadata only:** repository metadata, commit tree SHA, and the provider's fork/mirror
  API check — the fields needed for `tree_sha` and `dedup`. The query list is fixed before access,
  each read is logged, and the custodian is a single role that sees no labels, results or source.
- **Not allowed pre-open:** FINAL source contents, labels, results, scanner output, tarball or
  archive bytes, and any `snapshot_sha256` computed by reading FINAL bytes. A tarball digest is not
  metadata; defer it until `FINAL_OPENED`, or have an independent blinded custodian compute it
  without exposing bytes to the analyst.
- **Blinding integrity:** metadata must not be joined to labels, results or review records before
  `FINAL_OPENED`; the manifest carries the fetched fields sealed under the existing custody policy,
  not an analyst-visible join.
- **Effect if adopted:** the 556 tree errors and 556 dedup errors close; the 556 snapshot digest
  errors stay open until `FINAL_OPENED` or an R10 amendment defers them.
- **Alternative:** an R10 protocol amendment that defers FINAL metadata until after `FINAL_OPENED`.
  Doing nothing keeps the manifest schema-invalid.

## R2 — Rights and retention terms for FINAL repositories

**Question.** Every repository row references `authorization_expiry_utc` and `retention_terms`
(2,236 manifest schema errors). What may be stored, for how long, what must be deleted, and how
are licences respected?

**Recommendation (Kimi).** Apply purpose-limited licences and retention: delete restricted source,
caches and mirrors after corrections and audit retention, while preserving minimal provenance,
digests, notices and deletion records.

- **What may be stored:** only repository metadata, digests, count aggregates, licence and notice
  records, and deletion records. Where the licence does not permit security-research or benchmark
  use, do not store source, derived source excerpts or mirrors.
- **Licence handling:** record the licence identifier and NOTICE for every repository, restrict
  the corpus to licences that permit this evaluation, and keep attribution with the derived
  metadata.
- **Retention and deletion:** fix an authorization expiry horizon in
  `authorization_expiry_utc`; at expiry, or when the stated purpose ends, delete restricted
  source, caches, mirrors and derived copies, and keep the deletion log plus provenance, digests
  and notices for audit.
- **Decision owner:** the owner (D6, legal/policy). The terms artifact is written and approved
  before the manifest is signed.

## Next step

- **Captain:** rule on R1 as a protocol interpretation; if approved, record the allowlist and
  custody log format in the manifest build.
- **Owner (D6):** adopt the R2 terms artifact, including the expiry horizon for
  `authorization_expiry_utc`.
