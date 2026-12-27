# Red team campaigns

Dirgha RedTeam is a closed self-audit loop running on the existing security
plane:

```
find -> prove -> gate -> attack -> heal -> re-attack -> learn
```

The loop is an orchestrator plus injectable stage adapters. It introduces no
new policy engine and no new ledger: scope and campaign evidence are canonical
`dirgha.receipt/v1` receipts, and the scope ledger reuses the shared
hash-chained entry format.

Implementation: `src/redteam/` (`scope.ts`, `catalog.ts`, `campaign.ts`,
`fixture-campaign.ts`, `archive.ts`). Tests: `src/redteam/__tests__/`.

## Signed scope

A campaign only runs inside a scope document signed as a canonical receipt
(kind `redteam.scope`). A scope names:

- **targets** — `owned_path` (absolute local path), `loopback_url` (an
  http(s) origin on `127.0.0.0/8`, `::1` or `localhost`) or `sandbox_fixture`
  (a named in-repo fixture);
- **expiry** — `issued_at` / `expires_at`;
- **caps** — maximum iterations, maximum spend in USD and an optional
  wall-clock limit.

Verification fails closed by name on anything unsigned, tampered, expired,
not yet valid, over a cap, or outside the requested target. Public IP
addresses and third-party domains are rejected both when a scope is built and
again when it is verified, so hand-editing a scope cannot widen it. Signed
scopes are appended to a hash-chained scope ledger, which refuses to extend a
ledger that does not already verify.

## Campaign contract

`runCampaign` owns ordering, state and evidence:

- stages always run in the loop order above; a missing adapter is recorded as
  `not_attempted`, never invented, and a campaign with any non-completed stage
  ends `partial`, never `completed`;
- campaign state (`state.json`) is persisted after every stage;
- budgets are the tighter of the signed scope caps and any explicit request,
  and exhausting one halts the campaign with a reason such as
  `budget_exhausted:iterations` or `budget_exhausted:spend`;
- every executed stage transition writes one canonical campaign receipt
  (kind `redteam.campaign`) whose payload carries the previous receipt's
  SHA-256, so the receipts form a digest chain;
- a stage that throws, reports `failed`, or returns a malformed outcome halts
  the campaign and is recorded as failed.

A campaign directory holds `scope.json` (the signed scope), `state.json` and
`receipts.jsonl` (one canonical receipt per line). `verifyCampaignArtifact`
re-verifies the scope, every receipt signature, the digest chain and the
state/head agreement offline; changing one byte fails it.

## The loop stages

The v1 proof campaign (`createAppSecFixtureStages`, `runAppSecFixtureCampaign`)
drives the existing AppSec differential fixture against a loopback target. All
seven stages are wired; the receipts say exactly what each one did.

- **find** runs the deterministic AppSec probe runner and writes each
  confirmed finding's evidence, regression test and receipt.
- **prove** re-checks those artifact digests and re-runs each generated
  regression test against the target, requiring the test to fail (the
  weakness must reproduce) before the finding counts as proved.
- **gate** maps each proved finding through the attack-class catalog to the
  single class that claims that exact fixture case, derives the Guard rule
  proposal for the finding (`fromAppSecReceipt` -> `proposeGuardRule`), and
  evaluates it in the real Guard engine with built-ins disabled. The attack
  call must be denied by the proposed rule itself, not by default-deny. The
  proposal stays a draft: the campaign writes no Guard rules file, requests no
  approval and changes no policy.
- **attack** executes the finding's probe again and requires the finding
  verdict to reproduce.
- **heal** calls the AppSec heal proposal (`src/appsec/heal.ts`): a draft
  patch in an isolated git worktree, accepted only when the regression test
  fails before the patch and passes after it. The campaign never applies the
  patch to the caller's tree and never pushes.
- **re-attack** applies that verified patch inside the isolated worktree,
  boots the fixture from the patched tree, re-runs the probe and requires a
  clean verdict. A weakness that still reproduces fails the campaign, and the
  worktree is restored to its base commit either way.
- **learn** writes a deterministic summary artifact: per finding the class,
  the Guard rule proposal and decision, the heal rule, patch digest and
  before/after exit codes, and the re-attack verdict; plus a coverage delta
  that lists, per touched class, which catalog-claimed cases were exercised
  and which were not. It inflates no coverage claim.

Every stage is fail-closed and injectable: a missing predecessor, an unmapped
catalog case, a refused rule proposal, a non-deny Guard decision, a heal
refusal, an unverified heal, a still-vulnerable re-attack or a worktree that
cannot be restored fails the stage and halts the campaign. The probe runners
and the heal proposer can be replaced in tests or by future adapters as long
as they keep the same verdict/proposal contract.

## Self-modification archive

`src/redteam/archive.ts` is the append-only archive for accepted
self-modifications (Guard rules, scanner heuristics, prompts and skills). An
archive lives in a caller-provided directory as:

- `archive.jsonl` — one hash-chained `dirgha.receipt-chain-entry/v1` line per
  entry; each line wraps one canonical `dirgha.receipt/v1` receipt of kind
  `redteam.archive` whose payload is a `dirgha.redteam.archive-entry/1` entry;
- `archive.head.json` — a sidecar `dirgha.redteam.archive-head/1` anchor
  recording the entry count and head entry hash so tail truncation and
  duplicate appends are detectable.

The archive is append-only: `recordAcceptedUpgrade` and `recordRollback` only
append new lines. A rollback is a new entry (`event: "rollback"`,
`rollbackOf: <original entryId>`) and never deletes or edits the original
line; `readArchive` derives the effective status (`accepted` or `rolled_back`)
while the stored entry keeps its recorded status.

### Entry schema (`dirgha.redteam.archive-entry/1`)

| field | meaning |
| --- | --- |
| `schema` | `dirgha.redteam.archive-entry/1` |
| `entryId` | deterministic id: `redteam-archive:` + first 24 hex characters of the JCS SHA-256 of the entry without `entryId` |
| `sequence` | zero-based sequence number, equal to the chain entry `seq` |
| `event` | `accepted_upgrade` or `rollback` |
| `kind` | `guard_rule`, `scanner_heuristic`, `prompt` or `skill` |
| `title`, `summary` | non-empty human description |
| `patchSha256` | required strict lowercase 64-hex SHA-256 of the patch / modified artifact |
| `baseCommit`, `baseVersion` | optional base commit (40-hex) and version string |
| `measurementContext` | pinned context: `harness`, `command`, `corpusSha256` (64-hex), `modelId`, `undefendedBaseline` |
| `metrics` | measured `asr` and `utility` and `falsePositiveRate` (finite, `0..1`) plus `gateUnavailableCount` (finite non-negative integer) |
| `score` | computed `utility - asr - falsePositiveRate`, rounded to 12 decimals |
| `referenceEntryId`, `referenceScore` | the prior active accepted upgrade, or `null` / the undefended baseline score for the first entry |
| `scoreDelta` | computed `score - referenceScore`, rounded to 12 decimals (0 for a rollback) |
| `approvals` | approval evidence: `approvedDigest` (must equal `patchSha256`), `config` (`m`, `n`, `ttlSeconds`), registered `approvers`, signed S2 tickets, optional `requesterApproverId`, optional `agentKeyFingerprint`, optional `windowOpenedAt`, plus derived verified `verifiedApprovers`, `quorumMet`, `quorumRequired` |
| `rollback` | rollback reference: `{ kind: "git_commit", ref: <40-hex commit> }` or `{ kind: "signed_bundle", ref: <bundle id> }` |
| `rollbackOf` | original accepted upgrade `entryId` for a rollback, `null` otherwise |
| `status` | recorded status: `accepted` for an accepted upgrade, `rolled_back` for a rollback event |
| `recordedAt`, `prevEntryHash` | ISO timestamp and previous chain entry hash (`null` for the first entry) |

Approval evidence is verified with the existing
`verifyUnifiedApproval` / S2 ticket primitives (`src/safety/approval-contract.ts`,
`src/safety/lokahi-conformance.ts`): m-of-n quorum, distinct approver ids and
distinct keys, digest bindings against `patchSha256`, and no self-approval when
`agentKeyFingerprint` is supplied.

### API

From `src/redteam/archive.ts` (re-exported by `src/redteam/index.ts`):

- constants: `ARCHIVE_ENTRY_SCHEMA`, `ARCHIVE_RECEIPT_KIND`, `ARCHIVE_FILE`,
  `ARCHIVE_HEAD_FILE`, `ARCHIVE_HEAD_SCHEMA`, `ARCHIVE_APPROVAL_TOOL`,
  `ARCHIVE_ID_PREFIX`, `ARCHIVE_ENTRY_KINDS`, `ARCHIVE_EVENTS`,
  `ARCHIVE_STATUSES`, `ARCHIVE_ROLLBACK_KINDS`;
- helpers: `computeArchiveScore`, `computeArchiveScoreDelta`,
  `computeArchiveEntryId`, `archiveKeyFingerprint`, `archiveFilePath`,
  `archiveHeadPath`, `createArchiveApprovalTicket`;
- operations: `recordAcceptedUpgrade`, `recordRollback`, `readArchive`,
  `verifyArchive`.

### Refusal reasons

Every refusal is fail-closed with a stable machine-readable `reason`. Named
reasons include:

- fields and hashes: `archive_directory_invalid`, `archive_signer_invalid`,
  `archive_clock_invalid`, `archive_kind_invalid`, `archive_title_missing`,
  `archive_summary_missing`, `archive_patch_sha256_missing`,
  `archive_patch_sha256_invalid`, `archive_base_commit_invalid`,
  `archive_base_version_invalid`, `archive_measurement_context_missing`,
  `archive_harness_missing`, `archive_harness_command_missing`,
  `archive_corpus_sha256_missing`, `archive_corpus_sha256_invalid`,
  `archive_model_id_missing`, `archive_baseline_missing`,
  `archive_rollback_reference_missing`,
  `archive_rollback_reference_invalid`, `archive_metrics_missing`,
  `archive_score_invalid`, `archive_score_mismatch`,
  `archive_score_delta_invalid`, `archive_score_delta_mismatch`,
  `archive_reference_entry_missing`, `archive_reference_score_mismatch`,
  `archive_entry_id_mismatch`, `archive_sequence_mismatch`,
  `archive_duplicate_entry`, `archive_entry_not_found`,
  `archive_rollback_target_missing`, `archive_rollback_target_invalid`,
  `archive_already_rolled_back`, `archive_write_failed`;
- metrics: `archive_metric_missing:<path>`,
  `archive_metric_non_finite:<path>`,
  `archive_metric_out_of_range:<path>`;
- approvals: `approval_missing`, `approval_malformed`,
  `approval_digest_missing`, `approval_digest_invalid`,
  `approval_digest_mismatch`, `approval_config_invalid`,
  `approval_approvers_missing`, `approval_approver_invalid`,
  `approval_approver_key_invalid`, `approval_duplicate_approver_id`,
  `approval_duplicate_key`, `approval_insufficient_registered_approvers:<x>/<n>`,
  `approval_insufficient_quorum:<x>/<m>`,
  `approval_self_approval_forbidden`, `approval_signature_invalid`,
  `approval_expired`, `approval_outside_configured_window`,
  `approval_requester_excluded`, `approval_unregistered_approver`,
  `approval_replay_detected`, `approval_evidence_mismatch`,
  `approval_tool_mismatch`;
- archive verification: `archive_missing`, `archive_empty`, `archive_truncated`,
  `archive_head_missing`, `archive_head_malformed`, `archive_head_mismatch`,
  `archive_line_<n>_malformed_json`, `archive_line_<n>_empty`,
  `archive_line_<n>_not_object`, `archive_schema_unsupported`,
  `archive_read_failed:<detail>`, plus the receipt-chain and signature reasons
  from `src/receipts/chain.ts` (for example `entry_hash mismatch`,
  `prev_hash mismatch`, `payload_hash_mismatch`, `signature_invalid`) and
  chain-entry prefixes such as `entry[<n>]:archive_...`.

### Verification

`verifyArchive(directory, options)` re-verifies offline, line by line: every
receipt signature, the chain digests and sequence numbers, the head anchor,
each stored `entryId` against the recomputed id, the approval digest binding,
signatures and quorum, the rollback reference and target, and the computed
score and score delta. It returns an explicit structured verdict
`{ ok, reason, errors, records, headEntryHash, entries, verifiedEntries }`.

```sh
# Archive tests (offline, deterministic Ed25519 fixture keys).
npx vitest run src/redteam --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1

# Usage from code: record an accepted upgrade, roll it back, then verify.
# recordAcceptedUpgrade({ directory, signer, kind: "guard_rule", title, summary,
#   patchSha256, measurementContext, metrics, approvals, rollback })
# recordRollback({ directory, signer, entryId, rollback, approvals })
# verifyArchive(directory, { publicKey })
```

### Non-claims

The archive records self-modifications; it does not apply patches, change
Guard rules, or run a mutation engine. A valid archive entry attests that the
caller supplied and signed the recorded evidence and that the approvals
verified against the supplied approver keys; it is not a claim that the
measured attack-success-rate or utility numbers came from a live model or a
production corpus. The CLI `archive record` / `archive rollback` surface
does not create tickets or approver keys for the caller: recording requires
an already-complete approval evidence set, and the library functions remain
the only way to construct one programmatically. Tests use deterministic
fixture keys and offline fixtures, not real Dirgha identity keys or live
model calls, and a sidecar head anchor is only as trustworthy as where a
caller stores an external copy of the head hash.

## Honest limits

There is no attack-success-rate claim yet. The catalog (`catalog.ts`) maps
public taxonomies to probe templates, but only the AppSec fixture corpus is
executed by this campaign; the sandbox, MCP, approval, manifest, AgentDojo and
browser-journey suites are registered evidence, not part of this loop. No
stage calls a live model, and there is no mutation engine: the self-modification
archive records accepted upgrades and rollbacks but does not apply patches
itself. A campaign is not a penetration test and never targets anything
outside its signed scope.

## CLI

`dirgha redteam` exposes the same offline machinery without a script or a
model. Every action is deterministic for a given tree: no network, no live
model, no browser, no timestamps in printed output.

```sh
# Attack-class coverage from the live catalog (full report with --json).
dirgha redteam catalog

# The nightly self-audit scorer: fixed corpora, committed floors.
dirgha redteam self-audit
dirgha redteam self-audit --corpus=browser-qa-contract --no-self-test --json

# The v1 AppSec fixture campaign on loopback, then offline receipt
# verification. Refuses to append to an existing campaign artifact.
dirgha redteam campaign
dirgha redteam verify .dirgha/redteam/campaign

# Self-modification archive: metadata-only listing, offline verification,
# and approval-bound append of an accepted upgrade or rollback.
dirgha redteam archive list .dirgha/redteam/archive
dirgha redteam archive verify .dirgha/redteam/archive --key=public-key.pem
dirgha redteam archive verify .dirgha/redteam/archive \
  --trust-store=trust-store.json --json
dirgha redteam archive record .dirgha/redteam/archive \
  --input=entry.json --signing-key=private-key.pem --key-id=<key-id> \
  --at=<iso> --nonce=<hex>
dirgha redteam archive rollback .dirgha/redteam/archive \
  --entry=<entry-id> --input=rollback.json --signing-key=private-key.pem \
  --key-id=<key-id> --at=<iso> --nonce=<hex>
```

`catalog` reports exactly what the catalog can back. On the current tree:

```
Attack-class coverage: 12/12 covered, 0 partial, 0 none
  covered approval_bypass — N verified claim(s)
  ...
Suites registered: 13
```

`self-audit` runs `scripts/redteam-selfaudit.mjs` in-process (the same
`runSelfAudit` entrypoint the nightly workflow calls), scores each corpus
against `docs/validation/redteam-selfaudit-baseline.json`, and prints one line
per corpus plus totals. `--corpus=<id[,id]>` restricts the run and scores the
selected corpora against their committed floors; it does not lower a floor.
`--no-self-test` skips `scripts/__tests__/redteam-selfaudit.test.mjs`. Exit 0
only when every selected corpus is green.

The corpora are `sandbox-redteam`, `appsec-probes`, `browser-qa-contract`,
`gateway-injection`, `gateway-response-injection`, `receipt-malformed`,
`guard-gate-parity`, `eval-ci-gate`, `gate-parity-rust`, `arniko-audit` and
`builtin-secret-scanner`. Each entry invokes the repo's real test or gate
command (the committed vitest file, the offline eval gate,
`cargo test -p lokahi-gate --test gate_parity`, or
`cargo test -p arniko-audit --lib`), and any non-zero exit, missing report,
lost test case or exercised count below its floor fails the audit. The
`arniko-audit` corpus is the Scan-side (Arniko) instance of the same loop: the
Rust scanner library's SARIF/VEX normalisation, PURL dedup, budgeted scan,
symbolic patch and credential redaction tests run offline, with the harness's
ignored child-process helper counted as skipped; `builtin-secret-scanner`
covers the TypeScript built-in secret scanner rules, redaction and directory
limits. The committed floors live in
`docs/validation/redteam-selfaudit-baseline.json`; the latest committed run
(`docs/validation/evidence/redteam-selfaudit.json`) records 181 tests (180
passed, 1 ignored) across the eleven corpora, and a fresh run reports its own
counts against the same floors. Host-dependent corpora pin strict floors plus
fallback floors for the capability states a host may lack (bubblewrap
namespaces, cgroup v2 pids/memory), so a runner without cgroup delegation is
scored against its measured floor instead of failing every night.

`campaign` runs `runAppSecFixtureCampaign` against the in-repo AppSec loopback
fixture and then `verifyCampaignArtifact` over the written directory: signed
scope, every campaign receipt signature, the receipt digest chain and the
state/head agreement. The loop is the v1 fixture, so its clock is fixed and
its receipts are signed with a deterministic fixture key derived from a fixed
label — not a Dirgha identity key. Verify errors name a reason and never print
file contents. A tampered receipt or state file fails with exit 1.

Campaign artifacts land in `.dirgha/redteam/campaign` (or `--out=<dir>`);
`verify <dir>` re-checks one offline. `--at=<iso>` verifies at a chosen
instant when a scope window is being reproduced; the default is the fixture
clock the CLI writes with.

### Archive CLI

`archive list <dir> [--json]` reads the archive through `readArchive` and
prints only entry metadata: `sequence`, `entryId`, `event`, `kind`, recorded
`status`, derived `effectiveStatus`, `score`, `scoreDelta`,
`referenceEntryId`, `rollbackOf`, `entryHash` and `patchSha256`. It never
prints titles, summaries, approval evidence, tickets, key material or raw file
lines. The JSON envelope (`schema: "dirgha.redteam.cli.archive.list.v1"`)
also carries `count`, `headEntryHash`, `errors`, `pass` and `reason`. Exit 0
when the archive reads cleanly, 1 when it is missing, malformed or unreadable
(named reason), 2 on usage errors.

`archive verify <dir> [--key=<public-key.pem>] [--trust-store=<store.json>]
[--expected-count=<n>] [--expected-head=<sha256>] [--json]` calls
`verifyArchive` and prints PASS/FAIL with the entry and verified-entry counts,
head hash, trust mode and every named error. Trust follows the
`dirgha receipt verify` conventions:

- `--key=<public-key.pem>` pins one Ed25519 public key (PEM, or any key form
  `CryptoKeyInput` accepts) for every archive receipt signature;
- `--trust-store=<store.json>` loads a `dirgha.trust-store/v1` JSON document
  and resolves each receipt's `key_id` through it (this path also honours
  key `not_before` / `revoked_at` and status);
- when both are supplied the trust-store resolver takes precedence; when
  neither is supplied verification fails closed with `trust_store_required`
  (exit 1), it never auto-trusts.
- `--expected-count` and `--expected-head` are optional external checkpoints
  checked against the parsed entries in addition to `archive.head.json`, so a
  tail truncation or reordered/rewritten head fails with `archive_truncated`
  or `archive_head_mismatch`.
- A missing key file fails closed as `archive_key_read_failed`; an unreadable
  or malformed trust store fails closed as `archive_trust_store_invalid`.
  Verification errors are named reasons (`entry[<n>]:...`, chain and signature
  reasons, `archive_missing`, etc.) and no archive contents are printed.

`archive record` and `archive rollback` append through `recordAcceptedUpgrade`
and `recordRollback`:

- `record <dir> --input=<entry.json> --signing-key=<private-key.pem>
  --key-id=<id> [--trust-store=<store.json>] [--at=<iso>] [--nonce=<hex>]
  [--json]` appends an accepted upgrade. The input JSON carries the `kind`,
  `title`, `summary`, `patchSha256`, optional `baseCommit` / `baseVersion`,
  `measurementContext`, `metrics`, optional `scoreDelta` / `referenceEntryId`,
  complete `approvals`, and `rollback` reference.
- `rollback <dir> --entry=<entry-id> --input=<rollback.json>
  --signing-key=<private-key.pem> --key-id=<id> [--trust-store=<store.json>]
  [--at=<iso>] [--nonce=<hex>] [--json]` appends a rollback event for an
  accepted upgrade; the input JSON carries `rollback`, complete `approvals`,
  and optional `title` / `summary`.
- The CLI is approval-bound and never mints approvals: the `approvals` object
  must already contain the registered approver public keys, the `m`/`n`/`ttl`
  config and signatures over S2 tickets bound to the entry's `patchSha256`
  (mint them beforehand with `createArchiveApprovalTicket` or the S2
  tooling). Signing keys are read from files, never printed, and `--at` /
  `--nonce` are only passed when supplied (otherwise the library uses its
  clock and a random nonce). `--trust-store` is used to verify an existing
  archive whose signer keys are not the pinned signer key; without it the
  signing key's derived public key verifies the existing chain.
- Success emits `schema: "dirgha.redteam.cli.archive.record.v1"` or
  `schema: "dirgha.redteam.cli.archive.rollback.v1"` with the appended entry
  metadata and exits 0. A refusal (bad spec, insufficient quorum, digest
  mismatch, existing tampered chain, missing signer key, etc.) prints the
  named reason, writes nothing, and exits 1; missing flags exit 2.
