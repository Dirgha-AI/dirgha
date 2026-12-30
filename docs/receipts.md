# Dirgha Receipts

One canonical receipt/ledger format shared by every Dirgha module:
`dirgha.receipt/v1`. It is versioned, canonicalized with RFC 8785 JCS,
signed with Ed25519, hash-chained in ledgers, committed to with RFC 6962
Merkle checkpoints, and verifiable offline. No runtime dependency beyond
Node.js built-ins.

## Canonical receipt (`dirgha.receipt/v1`)

```json
{
  "schema": "dirgha.receipt/v1",
  "kind": "decision",
  "key_id": "canonical-2026-01",
  "algorithm": "Ed25519",
  "payload": { "action_id": "act-1", "decision": "ALLOW" },
  "payload_sha256": "<sha256 hex of JCS(payload)>",
  "issued_at": "2026-12-19T00:00:00Z",
  "nonce": "<>=16 chars, unique>",
  "signature": "<base64 Ed25519 over JCS(record without signature)>"
}
```

* Exact field set; additional members (including an embedded `public_key`)
  are rejected.
* `payload_sha256` is SHA-256 over the RFC 8785 canonical JSON of `payload`.
* The signature covers the canonical JSON of every member except `signature`.
* `key_id` names a trust-store entry; the receipt never embeds a public key.
* `kind` matches `^[a-z][a-z0-9._-]*$` (`decision`, `audit`, `run-record`, ...).
* `issued_at` is a non-empty timestamp string; `nonce` is at least 16 chars.

Schemas are committed under `src/receipts/schema/`:
`dirgha.receipt.v1.schema.json`, `dirgha.receipt-checkpoint.v1.schema.json`,
and `dirgha.trust-store.v1.schema.json`.

### Emit and verify

```ts
import { signReceipt, verifyReceipt, TrustStore } from "./receipts/index.js";

const receipt = signReceipt(payload, privateKey, {
  keyId: "canonical-2026-01",
  kind: "decision",
});

const result = verifyReceipt(receipt, { keyResolver: trustStore.resolver() });
// { ok: true, reason: "ok", format: "canonical", trust: "ed25519-verified",
//   state: "verified", key_id, algorithm, payload, receipt_sha256 }
```

`verifyReceipt` never throws on malformed input. Failures return `ok: false`
with a named reason: `malformed_receipt`, `payload_hash_mismatch`,
`signature_invalid`, `unknown_key_id`, `key_revoked`, `key_not_yet_valid`,
`invalid_key_timestamp`, `invalid_clock`, `key_id_mismatch`,
`unsupported_algorithm`, `trust_store_required`, `malformed_expected`,
`expected_mismatch`, `replay_detected`, `unsupported_schema`, `unknown_format`.

### Malformed-input guarantees

`src/receipts/vectors/malformed-v1.json` is a deterministic, committed corpus
of 82 malformed/adversarial cases (13 positive controls) with the exact
expected `ok`/`reason`/`format`/`state` for each. `malformed-corpus.test.ts`
replays every case through `verifyReceipt` and a representative subset
(including stdin) through `dirgha receipt verify`. Build it with
`src/receipts/__tests__/support/malformed-corpus.ts`; regenerate with
`DIRGHA_UPDATE_RECEIPT_CORPUS=1 npx vitest run src/receipts/__tests__/malformed-corpus.test.ts`.

Exact reasons for the malformed shapes:

* empty, whitespace-only, truncated or non-JSON text, arrays, numbers, `null`,
  booleans and `{}` → `unknown_format` (the CLI reports `malformed_input` for
  text it cannot parse and `no_records` for an empty list);
* any missing or extra envelope member → `malformed_receipt` (an embedded
  `public_key` or `scheme` makes the shape ambiguous → `unknown_format`);
* a foreign `schema` → `unsupported_schema` (through the CLI dispatcher:
  `unknown_format`), a non-`Ed25519` `algorithm` → `unsupported_algorithm`;
* `kind` that violates `^[a-z][a-z0-9._-]*$`, a non-object `payload`, a
  non-hex-64 `payload_sha256` or an empty `issued_at` → `malformed_receipt`;
* a changed payload or digest → `payload_hash_mismatch`; a signature that is
  not canonical base64 of 64 bytes, or belongs to another key →
  `signature_invalid`; `key_id` absent from the store → `unknown_key_id`,
  revoked → `key_revoked`;
* a registered kind whose payload lacks its marker → `kind_payload_mismatch`;
  unregistered kinds stay signature-only (`kind_known: false`).

Observed, deliberate permissiveness recorded by the corpus: JSON object keys
are last-wins inside the parser (a duplicated `payload_sha256` or `payload`
is the one verified), `verifyCanonical` does not yet enforce the emitter's
16-character nonce floor, and summary-only legacy kinds (`decision`, `audit`,
`run-record`, `guard.decision-log.head`) accept any object payload because
their historic shapes are free-form.

Options: `keyResolver`, `publicKey` (pinned), `keyId` (expected id),
`profile` (`default` | `ingest`), `expected` (payload field binding),
`allowUnsigned`, `hmacKey`, `trustEmbeddedKey`, `replayGuard`,
`signatureVerifier`, `now` (verification clock for key validity).

`expected` binds payload fields by subset: every key in `expected` must exist
in the verified payload and canonicalize to the same JCS bytes (key order and
control-character escaping do not matter), extra payload keys are allowed, a
non-object `expected` is `malformed_expected`, and a missing or different key
is `expected_mismatch`. `replayGuard` records the receipt token
(`nonce:<nonce>` for canonical receipts) only after verification and
`expected` pass; a second sighting is `replay_detected`. A failed verification
never consumes a token, and `expected` is checked before the guard.

The Rust verifier mirrors the canonical subset in
`crates/dirgha-core/src/receipt.rs`: `ReceiptReplayGuard`,
`payload_matches_expected`, `canonical_replay_token` and
`verify_canonical_receipt_with_options` (with `ReceiptVerifyOptions`), proven
against the same corpus (`src/receipts/vectors/receipt-replay-expected-v1.json`)
by `crates/dirgha-core/tests/receipt_replay_expected.rs`.

### Trust-store / Dirgha ID hook

Verification takes a callback, not a hard dependency on the identity module:

```ts
interface ReceiptKeyRecord {
  keyId: string;
  publicKey: string | KeyObject | Uint8Array; // PEM, KeyObject, or raw 32 bytes
  algorithm?: "Ed25519";
  status?: "active" | "revoked";
  revokedAt?: string | null;
  notBefore?: string | null;
}

interface ReceiptKeyResolver {
  (keyId: string): ReceiptKeyRecord | null | undefined;
  findByPublicKey?(raw: Uint8Array): ReceiptKeyRecord | null | undefined;
  list?(): ReceiptKeyRecord[];
}
```

Dirgha ID (UN2) plugs in with `keyResolverFromLookup(lookup, extras)` or by
passing its lookup object directly. A small reference `TrustStore` matching
`dirgha.trust-store/v1` ships for offline verification and frozen vectors;
revoked keys fail closed with `key_revoked`.

### Key clock policy

Both engines enforce one explicit, deterministic clock policy on resolved keys.
The verification clock defaults to the current time and is injectable (`now` in
TS, a `clock` argument in Rust), so tests and the shared corpus never read the
wall clock.

* `not_before` / `revoked_at` / the clock are parsed as RFC 3339 instants
  (`YYYY-MM-DDTHH:MM:SS[.frac]` with a `Z` or `±HH:MM` offset) to microsecond
  precision; fractions beyond six digits are truncated. Malformed key metadata
  fails closed with `invalid_key_timestamp`; a malformed injected clock fails
  with `invalid_clock`.
* `status: "revoked"` is authoritative and rejects with `key_revoked`
  regardless of `revoked_at` (including a future one).
* Otherwise `revoked_at <= clock` rejects with `key_revoked`, and
  `not_before > clock` rejects with `key_not_yet_valid`.
* Equality is a boundary: a key is valid exactly at its `not_before` and
  already revoked exactly at its `revoked_at`.
* A key with no timestamps behaves exactly as before. A receipt's own
  `issued_at` is not checked by the key clock policy; receipt age is a
  separate opt-in policy (see below).
* Status listings (`activeKeys` / `revokedKeys`) stay status-based; the clock
  applies when a key is resolved for verification.
* The trust-store schema has no expiry field, so there is no `key_expired`
  state; `revoked_at` is the only end-of-validity signal.

The full matrix (active/no dates, past/future/equal `not_before`, past/future/
equal `revoked_at`, revoked status, unknown key, malformed timestamps,
malformed clocks, offset and fractional clocks) is frozen in
`src/receipts/vectors/receipt-trust-clock-v1.json`, consumed by both the TS and
Rust suites.

### Receipt freshness (`issued_at`) policy

Key validity and receipt age are different questions. A signed receipt stays
replayable forever unless the verifier bounds its age, so freshness is an
explicit opt-in policy: leave `maxAgeSeconds` (TS) / no policy (Rust) unset and
behaviour is exactly as before, including a stale or future `issued_at`.
**Configuring the option is required for replay / freshness protection**; the
default is unlimited for backward compatibility, not a default window.

When configured, the injected clock (`now` in TS, the `clock` argument in Rust)
is reused and the following precedence applies after the signature and kind
binding have passed, so an unauthenticated receipt never reports a time-based
reason:

* `issued_at` is parsed with the same strict RFC 3339 microsecond parser as the
  key timestamps. A malformed value fails closed with `invalid_issued_at`.
* An age greater than `maxAge` fails with `receipt_expired`; a receipt issued
  exactly `maxAge` ago is still fresh.
* An `issued_at` ahead of the clock by more than `futureSkewSeconds` fails with
  `receipt_not_yet_valid`. The default skew is `0`, so any future stamp rejects;
  set `futureSkewSeconds` to tolerate bounded clock lead.
* A malformed clock fails with `invalid_clock`. A malformed policy
  (`maxAgeSeconds` not a non-negative whole number, or `futureSkewSeconds`
  without `maxAgeSeconds`) fails with `invalid_freshness_policy`.
* The policy applies to canonical `dirgha.receipt/v1` receipts only.
  Configuring it for a legacy, chain-only or checkpoint format fails closed
  with `freshness_not_supported` instead of silently skipping the check.

The matrix (fresh, stale, exact boundary, future with/without skew, malformed
`issued_at`, policy off, alternative clocks, invalid policy and clock) is frozen
in `src/receipts/vectors/receipt-freshness-v1.json`, consumed by both the TS and
Rust suites. `dirgha receipt verify --now <rfc3339> --max-age <seconds>`
(optionally `--future-skew <seconds>`) exposes the same policy on the CLI.

The strict `ingest` profile (`verifyForIngest(receipt, resolver)`) accepts only
Ed25519 receipts whose `key_id` resolves to an active trusted key that is valid
at the clock. HMAC-only, unsigned/chain-only and embedded-key-only legacy
records are rejected.

## Ledger, hash chain and Merkle checkpoints

A ledger entry wraps one canonical receipt:

```json
{
  "schema": "dirgha.receipt-chain-entry/v1",
  "seq": 0,
  "prev_hash": null,
  "receipt": { "...": "dirgha.receipt/v1" },
  "entry_hash": "<sha256 hex of JCS({schema, seq, prev_hash, receipt})>"
}
```

`prev_hash` is `null` at sequence 0 and the previous `entry_hash` afterwards.
Verification checks sequence continuity, `prev_hash`, `entry_hash`, and every
embedded receipt signature. Tampering, deletion and reordering fail closed.

`dirgha.receipt-checkpoint/v1` is a signed epoch head:

```json
{
  "schema": "dirgha.receipt-checkpoint/v1",
  "epoch": 1,
  "tree_size": 3,
  "merkle_root": "<RFC 6962 root hex>",
  "issued_at": "2026-12-19T00:00:00Z",
  "previous_checkpoint_sha256": null,
  "key_id": "canonical-2026-01",
  "algorithm": "Ed25519",
  "anchor": { "scheme": "witness", "reference": "anchor-1" },
  "signature": "<base64 Ed25519 over JCS(checkpoint without signature)>"
}
```

* Merkle leaves are the canonical JSON bytes of chain entries.
  `leaf_hash = SHA256(0x00 || leaf)`; `node_hash = SHA256(0x01 || left || right)`;
  empty root is `SHA256("")`; split at the largest power of two below `n`.
* `merkle_root` commits the first `tree_size` entries. A shorter ledger fails
  with `truncated: checkpoint covers N entries but only M are present`; a
  longer ledger is treated as a crash-window tail and the covered prefix must
  still match.
* `previous_checkpoint_sha256` links epochs; `verifyCheckpointChain` checks
  signatures, digests, increasing epochs and non-shrinking tree sizes.
* `anchor` is optional and covered by the signature. `publishCheckpointAnchor`
  runs an `AnchorHook` callback for Dirgha Witness anchors; `verifyLedger`
  accepts an optional `anchorVerifier`.

Proof helpers: `buildInclusionProof`, `verifyInclusionProofBundle`,
`buildConsistencyProof`, `verifyConsistencyProofBundle`, plus the RFC 6962
primitives in `src/receipts/merkle.ts`.

Rust mirrors this ledger contract in `crates/dirgha-core/src/chain.rs` and
`crates/dirgha-core/src/merkle.rs`, proven against the same frozen corpus
(`src/receipts/vectors/receipt-chain-v1.json`). It uses the same error strings,
the same RFC 6962 shape (no odd-leaf duplication) and the same truncation rule.
Replay guard and `expected` payload binding are implemented for canonical
receipts in both engines (see the options section above); the legacy dialects
keep the TS-only token shapes.

## Adapters for existing Dirgha records

`src/receipts/adapters.ts` maps existing records without rewriting history:

* **Decision receipts** (`dirgha.decision-receipt/1`):
  `emitFromDecisionReceipt` wraps the lossless source record in a canonical
  payload and re-signs; `decisionReceiptFromCanonical` recovers it exactly.
  `verifyLegacyDecisionReceipt` verifies the legacy Ed25519 signature when a
  pinned key or resolver key is available.
* **Audit log entries** (`src/safety/audit-log.ts`): `emitFromAuditEntry` /
  `auditEntryFromCanonical`; `verifyLegacyAuditEntry` and
  `verifyLegacyAuditChain` check the legacy hash chain.
* **Evidence bundles** (`dirgha.evidence-bundle/1`):
  `verifyLegacyEvidenceBundle` uses the pinned-key bundle verifier when a key
  is supplied, or resolves each receipt and the legacy checkpoint through a
  resolver.
* **Legacy receipt dialects** (embedded-key lab records, evidence-map records
  and core `ed25519-v1` / `hmac-sha256-dev` / `unsigned-dev` records):
  `verifyReceipt` detects and verifies them with the same trust-store rules;
  `verifyForIngest` rejects non-Ed25519 and untrusted embedded-key forms.
* **Guard decisions** (`src/safety/guard/decision-receipt.ts`):
  `emitGuardDecisionReceipt` wraps a deterministic payload (verdict, sorted
  rule ids, decisive rule id, policy version, action digest, trace digests,
  module) in a canonical `guard.decision` receipt; the Guard decision log
  embeds it per record. `verifyGuardDecisionReceipt` verifies offline and can
  bind the payload to the originating decision. The log head is pinned with a
  signed `dirgha.guard.decision-log.head.v1` record (`count` + `head`), which
  is what makes prefix truncation detectable; see `docs/GUARD.md` §3. WASM
  gate verdicts become canonical decisions through
  `src/safety/guard/wasm-gate.ts` (`enforceWasmGate`), so a `lokahi_gate.wasm`
  allow/deny is receipted by the same signer path and verifies offline; a
  receipt write failure fails closed with `guard.audit_unavailable`.
  The synchronous runtime permission engines
  (`src/safety/lokahi-runtime.ts`, `src/safety/headless-policy.ts`) are
  bridged by `src/safety/guard/runtime-receipts.ts`: their `check`/`checkCall`
  contract stays plain, and `enforceCheck`/`enforceCall` append one canonical
  decision (and `guard.decision` receipt) per evaluation when a `guardLog` is
  supplied. Engine rule ids are preserved, a decision with none gets a frozen
  `runtime_permission_allow|ask|deny` id, and a log or signing failure fails
  closed with `guard.audit_unavailable` (allow/ask -> deny, deny stays deny).
  `createToolExecutor` accepts the same `guardLog` option and awaits the engine's
  `enforce*` path (or bridges a synchronous `PermissionEngine`) so builtin and
  MCP-bridged tool calls record one decision each. Default product entry
  points construct one shared log through `createDefaultGuardDecisionLog()`
  (`DIRGHA_GUARD_LOG` or `~/.dirgha/audit/guard-decisions.jsonl`), signing
  every record when a local Dirgha ID key exists (`DIRGHA_IDENTITY_DIR` or
  `~/.dirgha/identity`) and writing unsigned hash-chained records when no key
  is configured; malformed identity state or an invalid existing log fails
  closed. Concurrent `append()` calls are serialized per log instance, per
  resolved path within one process, and across OS processes through a
  `<resolved log path>.lock` sidecar around the read/verify + chain + write
  critical section (10 s acquisition timeout, 30 s stale threshold, fail
  closed with `GuardDecisionLogLockError`; see `docs/GUARD.md` §3). Limits:
  coordination assumes local filesystem `O_EXCL`/`rename` semantics and a
  shared wall clock (not NFS or clock-skewed hosts), and symlink aliases to the
  same file are not canonicalized.
  `dirgha guard pin-head` writes the head pin file atomically and
  `dirgha guard verify-head` verifies it offline (PASS/FAIL) and binds it to a
  log's count + head. `pin-head --anchor` (or `anchor-head`) appends the pin
  to an append-only, hash-chained local anchor registry
  (`dirgha.guard.decision-log.head-anchor.v1`, default
  `~/.dirgha/guard/head-anchors.jsonl`); `dirgha guard verify-anchor` verifies
  the pin, the chain, and that the log extends the latest anchor, so a log and
  pin rolled back together still fails while the registry survives. Not
  covered: external anchoring or timestamping — the registry is local, so
  deleting or tail-truncating it is undetectable — and no Rust host gate emits
  `guard.decision` in this tree (`crates/lokahi-gate` uses its own
  `GateVerdict`/`AuditLedger`).
* **Guard rule proposals** (`src/security/findings-to-rule.ts`): a scan
  finding maps to a `deny`/`ask` rule proposal bound to a `policy_override`
  approval by digest. Approval emits `guard.rule-approved` and application
  emits `guard.rule-applied` canonical receipts; both verify offline with
  `verifyGuardRuleReceipt`. The proposal itself is a draft, not a rule.
* **Pay spend decisions** (`src/pay/`): `pay.spend.decision` is written
  before the rail runs (a receipt failure refuses the spend) and
  `pay.spend.outcome` after it. Both are canonical receipts over a
  deterministic intent digest; the module holds no keys and the external
  rail stays behind `PayRailClient`. The `spend` approval record that both
  receipts bind (`approval_digest`) is created in-repo by `requestPayApproval`
  in `src/pay/approval-request.ts`.
* **Mail send decisions** (`src/mail/`): `mail.send.decision` is written
  before the mail client runs (a receipt failure refuses the send) and
  `mail.send.outcome` after it. Both are canonical receipts over a
  deterministic intent digest (recipient, subject, body and attachment
  digests, purpose); the module holds no credential and the external Machine
  Mail module stays behind `MailClient`. The `mail_send` approval record is
  created in-repo by `requestMailApproval` in `src/mail/approval-request.ts`.

### Honest `legacy-unchecked` state

Verification results carry `state`:

* `verified` — signature/trust checks passed (canonical or keyed legacy).
* `failed` — integrity, signature, key or shape check failed.
* `legacy-unchecked` — the legacy hash chain is intact but the record has no
  verifiable signature or no key was supplied (for example an unsigned audit
  entry, or a decision receipt without `--key` / `--trust-store`). `ok` is
  `false` and `legacy_unchecked` is `true`; no success is claimed.

## CLI

```bash
dirgha receipt verify --in receipt.json --trust-store trust-store.json
dirgha receipt verify --in ledger.jsonl --checkpoint checkpoint.json --trust-store trust-store.json
dirgha receipt verify --in audit.ndjson --format jsonl
dirgha receipt verify --in bundle.json --key public.pem
cat receipt.json | dirgha receipt verify --in - --trust-store trust-store.json
dirgha receipt verify --in receipt.json --key receipt.pub.pem   # a dirgha.lokahi-trace.v1 trace
```

`--in -` reads the record from stdin; everything else is unchanged.

Output is always JSON. A canonical receipt carries `kind`, `kind_known` and a
kind-specific `kind_summary` (no secret material). Exit codes: `0` verified,
`1` failed or `legacy-unchecked`, `2` usage error.

### Trace documents (`dirgha.lokahi-trace.v1`)

`dirgha demo --out <dir>` writes a signed `dirgha.lokahi-trace.v1` trace
(`receipt.json`, plus a convenience copy of the public key in
`receipt.pub.pem`). `dirgha receipt verify --in receipt.json --key receipt.pub.pem`
verifies its hash chain and Ed25519 head signature offline with the same
pinned-key rules as every other receipt:

* verified: `{ "ok": true, "format": "lokahi-trace", "trust": "ed25519-verified", "state": "verified" }`, exit 0;
* no `--key`: fails closed with `reason: "public_key_required"`, exit 1;
* tampered trace: fails with `chain_broken_at_entry_N` (edited) or
  `signature_invalid:…` (rehashed without the private key).

### Known canonical kinds

The verifier understands every kind the security plane emits in this tree:

| kind | emitted by | payload marker |
| --- | --- | --- |
| `guard.decision` | `src/safety/guard/decision-receipt.ts` | `source_schema: dirgha.guard.decision-log.v1` |
| `guard.decision-log.head` | `src/safety/guard/decision-log.ts` (head pin) | signed `dirgha.guard.decision-log.head.v1` record |
| `guard.rule-approved` | `src/security/findings-to-rule.ts` | `source_schema: dirgha.guard.rule-proposal.v1`, `event: approved` |
| `guard.rule-applied` | `src/security/findings-to-rule.ts` | same marker, `event: applied` |
| `pay.spend.decision` | `src/pay/spend-adapter.ts` | `source_schema: dirgha.pay.spend-receipt-payload/v1`, no `outcome` |
| `pay.spend.outcome` | `src/pay/spend-adapter.ts` | same marker with `outcome` |
| `heal.proposed` | `src/appsec/heal.ts` | `source_schema: dirgha.appsec.heal-proposal.v1`, `event: proposed` |
| `heal.applied` | `src/appsec/heal.ts` | same marker, `event: applied` |
| `redteam.campaign` | `src/redteam/campaign.ts` | `payload.schema: dirgha.redteam.campaign-receipt/1` |
| `redteam.scope` | `src/redteam/scope.ts` | `payload.schema: dirgha.redteam.scope/1` |
| `redteam.archive` | `src/redteam/archive.ts` | `payload.schema: dirgha.redteam.archive-entry/1` |
| `mail.send.decision` | `src/mail/mail-adapter.ts` | `source_schema: dirgha.mail.send-receipt-payload/v1`, no `outcome` |
| `mail.send.outcome` | `src/mail/mail-adapter.ts` | same marker with `outcome` |
| `job.execution` | `src/jobs/evidence.ts` | `schema: dirgha.job.execution-receipt/v1` |
| `job.verification` | `src/jobs/evidence.ts` | `schema: dirgha.job.verification-receipt/v1` |
| `decision`, `audit`, `run-record` | adapters / frozen vectors | free-form (signature-only) |

A registered kind whose payload does not carry that kind's marker fails closed
with `kind_payload_mismatch`, so a valid signature over the wrong payload shape
is never reported as a verified receipt of that kind. Unregistered kinds keep
signature-only verification and report `kind_known: false`. The registry lives
in `src/receipts/kinds.ts`; the Rust mirror in
`crates/dirgha-core/src/receipt_kind.rs` enforces the same markers and is proven
against the shared corpus `src/receipts/vectors/receipt-kind-binding-v1.json`
by both suites. Trust-store documents (`dirgha.trust-store/v1`) are likewise
parseable in Rust (`crates/dirgha-core/src/trust_store.rs`) with the same
fail-closed field, encoding and duplicate-key rules, and the same in-memory
resolver surface: lookup by `key_id` or public key, active/revoked listing,
add/revoke round-trip, fingerprints, and the shared `unknown_key_id` /
`key_revoked` / `key_not_yet_valid` clock policy. The shared corpus
`src/receipts/vectors/receipt-trust-v1.json` pins that agreement for both
suites, `receipt-trust-clock-v1.json` pins the key clock matrix, and
`receipt-freshness-v1.json` pins the receipt `issued_at` freshness policy.

The legacy receipt dialects verify in Rust too:
`crates/dirgha-core/src/receipt_legacy.rs` mirrors the `labs`, `contextdesk`
and `core` branches of `verifyReceipt` — embedded-key trust, the labs hash
binding, Ed25519/HMAC/unsigned core schemes and the strict `ingest` profile —
with identical reason strings. Both suites consume
`src/receipts/vectors/legacy-dialects-v1.json`, so no dialect can be
"implemented" on one side only. The canonical `dirgha.receipt/v1` envelope is
still verified by `crates/dirgha-core/src/receipt.rs`; the legacy entry point
reports `unsupported_format` for it rather than keeping a second
implementation.

## CI verification of test-emitted receipts

CI verifies every `dirgha.receipt/v1` the Node test runs emit, in the same run
that produced it. Setting `DIRGHA_RECEIPT_RECORD_DIR` makes the CLI's
`signReceipt` and the control plane's `signCanonicalReceipt` append each
emitted receipt to a per-process JSONL log (`dirgha.receipt-record/v1`): a
`dirgha.receipt-chain-entry/v1` entry chained to the previous receipt, plus
the signer's raw Ed25519 public key. The `unit` job in `ci-fast.yml`, the
Linux leg of the `typescript` job in `ci-heavy.yml`, and the
`control-plane-receipts` job in `ci-heavy.yml` run
`scripts/verify-test-receipts.mjs` right after the tests.
It checks every recorded receipt:

* against the published JSON Schema
  (`src/receipts/schema/dirgha.receipt.v1.schema.json`);
* by recomputing `payload_sha256` over JCS(payload);
* by verifying the Ed25519 signature under the recorded public key;
* by replaying the hash chain (`seq`, `prev_hash`, `entry_hash`).

Zero recorded receipts fails the gate. Kind/payload binding is left to the
verifier tests because several suites emit mislabelled receipts on purpose to
prove the verifier rejects them. The recorder is a no-op when the variable is
unset. The log is self-attested: the public key is recorded beside the receipt
and the chain is unkeyed, so the gate catches broken or tampered emitters in
the run rather than a forged log.

Run the same check locally after `npm run build`:

```bash
DIRGHA_RECEIPT_RECORD_DIR=/tmp/dirgha-receipts \
  npx vitest run --dir src --config vitest.offline.config.ts
node scripts/verify-test-receipts.mjs --dir /tmp/dirgha-receipts --json
```

## Conformance vectors

`src/receipts/vectors/receipts-v1.json` contains frozen cross-format vectors:
strict-JCS canonical receipts (including tampered, revoked-key and forged-key
cases), embedded-key/evidence-map/core legacy dialects, and Dirgha-style
evidence/audit records with their canonical emissions. Tests assert every
frozen ingest expectation, deterministic re-emission from a fixed test seed,
default-profile HMAC/unsigned behaviour, adapter round-trips and CLI output.

## Limitations

* Offline only: anchoring is a hook/metadata field; no network publishing is
  performed here.
* The CI receipt gate covers `dirgha.receipt/v1` receipts emitted through the
  Node signers (`src/receipts` and `packages/control-plane`); Rust receipts
  are verified by the Rust workspace tests and the shared conformance vectors.
* Strict RFC 8785 JCS serializes integral numbers as integers (`1.0` -> `1`);
  legacy artifacts authored with non-JCS float formatting must be re-emitted
  through an adapter rather than verified byte-for-byte as canonical.
* A valid signature proves integrity and authorship, not that the recorded
  statement is true or that an action was permitted.
