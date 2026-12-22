# Shared Spend Authority (`dirgha spend`)

Local, capped spend ledger for metered internal usage (model tokens, compute,
scans, postage) across avatars, teams, swarms, relays, scans, sessions, and
inboxes. It is **not** a payment rail and holds no user funds; external
settlement backends plug in behind the same interface in later slices.

Licensed under Apache-2.0.

## Model

An **envelope** fixes a currency (`usd_cents`, `micro_usdc`, or `sats`) and
four fail-closed caps for one scope (`avatar|team|swarm|relay|scan|session|inbox`):

| Cap | Meaning |
| --- | --- |
| `perTxCap` | Maximum for a single authorization. |
| `dayCap` | Maximum `reserved + spent` for reservations created in one UTC day bucket (`YYYY-MM-DD`). |
| `lifetimeCap` | Maximum `reserved + spent` over all time. |
| `cumulativeCap` | Maximum total ever authorized (includes released reservations), bounding reserve/release churn. |

All four caps must be explicitly supplied positive safe integers. Zero,
negative, fractional, non-finite, or missing caps are rejected at creation
(`INVALID_CAP`), and a stored envelope whose caps or policy hash were tampered
with denies authorization (`POLICY_INVALID`). There is no implicit
"unlimited"; pass an explicit large safe integer if that is intended.

Amounts are integer minor units and must be positive safe integers. All
arithmetic checks safe-integer overflow (`CAP_OVERFLOW`) and never wraps or
goes negative. `remaining` reports `perTx`, `day`, `lifetime`, `cumulative`,
and the minimum `spendable`.

### Lifecycle

1. **Authorize / reserve** (`authorize`, alias `reserve`): atomically checks
   the envelope, expiry, payee allowlist (when configured), and all four caps,
   then inserts an `in_flight` reservation, a journal entry, a signed audit
   event, and a signed reserve receipt in one `BEGIN IMMEDIATE` transaction.
   A denial returns a `reasonCode` and leaves zero mutations.
2. **Commit** (`commit`): moves an `in_flight` reservation to `committed` with
   a `settlementRef` (and optional `txHash`), appends a commit entry, audit
   event, and signed commit receipt. Re-committing with the same reference is
   idempotent and returns the original receipt; a different reference returns
   `SETTLEMENT_CONFLICT`.
3. **Release** (`release`): moves an `in_flight` reservation to `released`
   with a required reason, freeing day/lifetime room while keeping cumulative
   throughput consumed. Idempotent for the same reason; a different reason is
   `RELEASE_CONFLICT`; committing a released reservation is refused, and
   releasing a committed reservation is refused.

An `in_flight` reservation is fail-closed across crashes: it stays `in_flight`,
continues to count against day/lifetime caps, and is never auto-released. An
operator release is always an audited mutation with a reason.

### Idempotency

Each reservation has a unique `(envelopeId, idempotencyKey)` pair and a unique
reserve key `sha256(actionDigest || idempotencyKey)`. Replaying the same key
with the same action digest, action id, amount, payee, and purpose returns the
original decision/reservation with `idempotent: true`. Reusing the key or
reserve key for a different action returns `IDEMPOTENCY_CONFLICT`. Concurrent
writers are serialized by SQLite transactions and the unique constraints, so
two reservations with the same key produce exactly one reservation.

## Ledger schema (`node:sqlite`)

- `spend_envelopes` — policy fields, policy version hash, status, timestamps.
- `spend_reservations` — idempotency/reserve keys, action binding, amount,
  status (`in_flight|committed|released`), UTC day bucket, settlement fields.
- `spend_entries` — immutable journal entries (`reserve|commit|release`),
  hash-chained with `prevHash`/`hash` (RFC 8785 JCS + SHA-256).
- `spend_receipts` — signed `dirgha.spend-receipt/1` receipts bound to the
  action, policy hash, and journal entry.
- `spend_audit` — signed hash-chained audit events (`envelope.created`,
  `reservation.reserved`, `reservation.committed`, `reservation.released`).

Signatures use Ed25519 over canonical JSON with the repository's existing
JCS/fingerprint primitives. Receipts and audit events carry an `issuer`
fingerprint that verification checks against the trusted public key.

## Dry-run backend

Dry-run is the CLI default. It opens an in-memory SQLite database seeded
read-only from the live ledger file when it exists, runs the same policy and
state-machine code, marks results `dryRun: true`, and discards all state when
closed. It creates no database, key, journal, or directory. Pass `--apply` to
persist a live mutation.

## CLI

```bash
dirgha spend keygen --out ~/.dirgha/spend/ledger.key.json --json

dirgha spend create-envelope --apply \
  --workspace ws_1 --scope-kind avatar --scope-id avt_1 \
  --currency usd_cents --per-tx 500 --day 2000 --lifetime 10000 --cumulative 20000 \
  --json

dirgha spend authorize --apply --envelope <env_id> \
  --idempotency-key run-42 --action-id act-1 \
  --action-digest sha256:<64 hex> --amount 120 --payee provider-a --json

dirgha spend commit --apply --reservation <res_id> \
  --settlement-ref settle-1 --tx-hash 0x... --json

dirgha spend release --apply --reservation <res_id> --reason cancelled --json

dirgha spend status --json
dirgha spend export --db <path> --out bundle.json --public-key-out bundle.pub.pem --json
dirgha spend verify --in bundle.json --key bundle.pub.pem --json
dirgha spend verify --db <path> --key ~/.dirgha/spend/ledger.key.json --json
```

Mutating commands (`create-envelope`, `authorize`/`reserve`, `commit`,
`release`) are dry-run without `--apply`. `--key <keyfile>` selects the
signing key (default `<db>.key.json`, auto-created on the first live mutation
with mode 0600; the private key is never printed). `status` is a read-only
snapshot. `verify` returns exit code 0 only when the bundle verifies.

## Offline verification

`verifySpendExport(bundle, publicKeyPem)` is pure and network-free. It checks:

- export schema and field shapes;
- Ed25519 signatures and issuer fingerprints on every receipt and audit event;
- receipt binding to reservation fields, policy hash, and journal entry;
- entry and audit hash chains (sequence, `prevHash`, recomputed hash);
- audit-event agreement with envelopes and reservation transitions;
- state-machine consistency and presence/absence of commit/release artifacts;
- cap conservation per envelope: non-negative safe sums, `reserved + spent <=
  lifetimeCap`, per-UTC-day `reserved + spent <= dayCap`, total authorized
  `<= cumulativeCap`, and each reservation `<= perTxCap`.

Any changed field, broken link, missing artifact, wrong key, or conservation
violation fails verification with named errors. Truncating the tail of an
export is only detectable with an external anchor/checkpoint; this slice does
not claim truncation detection.

## Control-plane integration (Avatars, teams, relays)

The control plane wires its module budgets to the same shared ledger:

- **Ledger and signer.** Each workspace has one local ledger beside the
  control-plane SQLite file (`<db-dir>/spend/<workspace-hash>.sqlite`), signed
  with the existing workspace Ed25519 key (encrypted at rest under the master
  key; no new secrets or plaintext key files). Receipts and audit events verify
  offline with the workspace public key.
- **Avatar usage.** `POST /api/v1/workspaces/:wid/avatars/:aid/usage` accepts
  `cents`, optional `note`, optional `idempotencyKey` (or the
  `Idempotency-Key` header) and optional `dryRun: true`. For a positive avatar
  budget it reserves and commits a ledger entry; the response includes a
  `spend` summary with `envelopeId`, `reservationId`, `receiptId`, `entrySeq`,
  `entryHash`, `auditId`, `auditHash`, `policyVersionHash`, and per-scope links.
  Replaying the same key and amount returns the original receipt with
  `idempotent: true`; reusing it for a different amount is a 409
  `IDEMPOTENCY_CONFLICT`. Over-budget is a 409 `conflict` with
  `details.reasonCode` (`CAP_LIFETIME`, `CAP_PER_TX`, etc.) and zero mutations.
  A legacy budget of `0` keeps its documented unlimited behavior. Dry-run uses
  an in-memory snapshot, creates no ledger file or workspace key, and leaves
  rows untouched.
- **Team hierarchy.** Team budgets live on `avatar_teams` (`budgetCents`,
  `spentCents`, exposed on team DTOs) and map to a `team` envelope. Member
  avatar usage reserves the parent team envelope before the avatar envelope;
  any denial releases partial reservations, and successful commits update both
  avatar and team `spentCents` once.
- **Relay legs.** A relay with a positive `budgetCents` and `legBudgetCents`
  reserves one `relay` envelope reservation per leg at enqueue. At cap the leg
  is denied and the relay parks with `relay_budget_parked` carrying
  `reasonCode`. A successful run commits the reservation; a terminal failed
  run or cancelled queued leg releases it and returns the budget to the relay
  row.
- **Approval-gated raises.** Raising an avatar or team budget via `PATCH`
  (`budgetCents` above a positive current budget) and the existing relay
  `POST /avatar-relays/:id/raise-budget` only open a pending approval
  (`avatar.budget` / `avatar.team` / `avatar.relay`, action `raise_budget`).
  On approval the target row is updated and the ledger envelope caps are raised
  through `updateEnvelopeCaps`, which appends a signed `envelope.caps_updated`
  audit event bound to the approval id and applies once (replays return
  `already_applied`). The control plane also records a durable
  `spend.budget_raised` event (and a `spend_caps_raised` relay event) carrying
  the envelope id, audit id/hash, policy hash, and new budget; no secrets are
  recorded.
- **Historical receipts.** Raising caps keeps earlier reservations on the
  policy version they were authorized under. The offline verifier replays the
  signed `envelope.caps_updated` events to check the envelope timeline and
  accepts receipts bound to any historical policy version for that envelope.

## Limits / what is not in this slice

- No live payment rails, wallets, escrow, or custody; internal usage credits
  only. External settlement adapters arrive in a later slice.
- Approval raises default to single-approver decisions using the existing S2
  approval flow. The approval center can be configured for m-of-n quorum
  (`docs/APPROVALS.md`), but spend does not yet use multi-party quorum or
  dual-signature escrow.
- SQLite is local single-node storage; multi-node deployment needs a shared
  database backend.
- A valid signature proves integrity and authorship, not that metered work
  was actually performed.
