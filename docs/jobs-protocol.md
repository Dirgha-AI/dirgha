# Jobs protocol: `dirgha.job.v1`, projections and the job service contract

> **Phase 0–1.** This is the Dirgha side of the zero-rake agentic marketplace:
> one canonical job document, a lossless adapter for the existing
> `dirgha.gpu-job.v1` routing document, public/private projections, execution
> and verification receipts, and the `dirgha jobs`, `dirgha wallet`,
> `dirgha market` and `dirgha receipts` CLI commands. It is offline by
> construction: with no service URL configured the CLI runs a local simulated
> adapter and marks every response `simulated: true`. No real payment rail is
> contacted and no funds move.

<!-- evidence: src/jobs/__tests__/schema.test.ts -->

## 1. The canonical job document

`src/jobs/schema.ts` defines `dirgha.job.v1`. Validation is a closed allowlist:
an unknown field is a rejection, not a default. The document is data, never a
command; instructions and inputs are referenced by content digest or bounded
ref.

```json
{
  "schema": "dirgha.job.v1",
  "job_id": "job_9f2a7c1e4b6d8f0a2c4e6b8d",
  "revision": 1,
  "created_at": "2026-12-27T10:00:00Z",
  "expires_at": "2027-01-05T10:00:00Z",
  "requester": {
    "principal_id": "principal_requester_01",
    "wallet_id": "wal_workshop_coop",
    "approval_policy_id": "apol_standard_v1"
  },
  "worker_constraints": {
    "party_types": ["agent", "human", "robot", "guild", "factory"],
    "required_capabilities": ["digital.research"],
    "jurisdictions": ["NL"],
    "max_price": { "amount_minor": "100000", "currency": "usd_cents" },
    "excluded_principal_ids": []
  },
  "fulfillment": {
    "kind": "digital",
    "input_schema": { "type": "object", "properties": { "topic": { "type": "string" } } },
    "output_schema": { "type": "object", "properties": { "report_ref": { "type": "string" } } },
    "instruction_refs": ["sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    "output_visibility": "private",
    "delivery_deadline": "2027-01-04T10:00:00Z",
    "safety_policy_ref": null
  },
  "milestones": [
    {
      "milestone_id": "ms_1",
      "title": "Agreed deliverable",
      "amount": { "amount_minor": "70000", "currency": "usd_cents" },
      "verification": { "method": "requester" }
    },
    {
      "milestone_id": "ms_2",
      "title": "Final acceptance",
      "amount": { "amount_minor": "30000", "currency": "usd_cents" },
      "verification": { "method": "evidence-bundle" }
    }
  ],
  "payment": {
    "rail": "simulated",
    "escrow_policy": "full-reservation-before-start",
    "zero_rake": true,
    "third_party_cost_terms_ref": null,
    "platform_fee_minor": "0"
  },
  "acceptance": {
    "requester_release_required": true,
    "review_deadline": "2027-01-06T10:00:00Z",
    "dispute_policy_ref": "dsp_standard_v1"
  },
  "discovery": { "visibility": "private", "public_summary_ref": null },
  "terms_integrity": { "canonicalization": "RFC8785", "previous_revision_digest": null }
}
```

| Area | Rule |
|---|---|
| `schema` | exactly `dirgha.job.v1` |
| `job_id` | `job_<id>` or `gpu-<24 hex>` (adapted GPU jobs keep their legacy id) |
| `revision` | integer 1..1,000,000; `terms_integrity.previous_revision_digest` chains revisions |
| `requester` | `principal_*`, `wal_*`, `apol_*` identifiers; no free-form text |
| `worker_constraints` | party types from `agent`, `human`, `robot`, `guild`, `factory`; capability vocabulary refs or `sha256:` digests; uppercase jurisdiction codes; `max_price` in minor units; bounded excluded principals |
| `fulfillment` | `kind` from `compute`, `digital`, `service`, `logistics`, `production`; JSON schemas bounded in bytes and depth; `instruction_refs` are `sha256:` digests; `output_visibility` from `private`, `parties`, `public`; `delivery_deadline` is an ISO-8601 UTC instant; `compute` carries the model, task class, GPU-second estimate and idempotency key |
| `milestones` | 1..32 entries, unique `ms_*` ids, each with an amount and a verification rule (`requester`, `third-party`, `evidence-bundle`, `deterministic-check`, `oracle`) |
| `payment` | `rail` from `simulated`, `lightning`, `usdc-base`, `bank-transfer`, `card`; `escrow_policy` is `full-reservation-before-start`; `zero_rake` is `true` and `platform_fee_minor` is `"0"` |
| `acceptance` | `requester_release_required` is `true`; review deadline and dispute policy ref are required |
| `discovery` | `visibility` from `private`, `invite-only`, `public`; public listings need a `public_summary_ref` |
| `terms_integrity` | `canonicalization` is `RFC8785`; the previous revision digest is `null` on revision 1 and a `sha256:` digest afterwards |
| `legacy` | optional GPU binding `{ schema: "dirgha.gpu-job.v1", job_digest }` |

Bounds: document ≤ 65,536 bytes, each schema ≤ 4,096 bytes and depth ≤ 8,
titles ≤ 200 characters, refs ≤ 32, excluded principals ≤ 128. Strings are NFC
normalised and reject control characters. `prepareJobDraft` validates a draft,
computes the terms digest and returns preview warnings without writing state;
`checkJobFreshness` compares `expires_at`, `delivery_deadline` and
`review_deadline` against a supplied clock.

## 2. Canonicalization, digests and exact money

`src/jobs/canonical.ts` builds on `src/evidence/canonical.ts`:

- **JCS canonicalization** — RFC 8785 over the document; `jobTermsDigest`
  returns `sha256:<hex>` of the canonical bytes.
- **Accepted terms** — `acceptedTermsDigest` binds the job digest, the accepted
  bid digest and the revision, so an approval names exact terms.
- **Exact money** — `parsePriceToMinorUnits` parses a decimal price string to
  integer minor units without floating point; `formatMinorUnits` renders it
  back. `usdNumberToMinorUnits` is the only float boundary and rejects
  non-finite or over-precise input.
- **Zero rake** — `checkZeroRakeAllocation` requires
  `platform_fee_minor === "0"`, `zero_rake === true`, and milestone amounts
  that sum to the job ceiling or less, with no platform cut.
- **Revision chain** — `verifyRevisionChain` checks that each revision's
  `previous_revision_digest` equals the prior document's digest.

## 3. GPU adapter

`src/jobs/adapters/gpu.ts` maps the existing `dirgha.gpu-job.v1` document
(`src/gpu/job-spec.ts`) to and from `dirgha.job.v1` without losing fields:

- `gpuJobToCanonicalJob` produces a `compute` fulfillment with the model, task
  class, estimated GPU seconds and idempotency key, a single milestone, a
  `legacy` binding carrying the original `gpuJobSpecDigest`, and the original
  `gpu-<24 hex>` job id.
- `canonicalJobToGpuJob` reverses the mapping and fails closed when the
  canonical job is not a GPU compute job or its legacy digest does not match.
- The round-trip is lossless: the adapted document canonicalizes to the same
  digest and the GPU spec digest is preserved in `legacy.job_digest`.

`dirgha gpu` and `dirgha.gpu-job.v1` readers are unchanged.

## 4. Public and private projections

`src/jobs/projections.ts` defines two views:

- **Public projection** (`dirgha.job-public.v1`) is a strict allowlist: a
  derived `public_job_id`, fulfillment kind, required capabilities,
  jurisdictions, price ceiling, deadline, milestone count and verification
  methods, and the public summary ref. It never carries the private job id,
  requester principal/wallet/policy references, instruction refs, input/output
  schemas, excluded principals, milestone titles or amounts, legacy binding or
  compute idempotency key. `assertPublicProjectionSafe` fails closed if any
  private field appears.
- **Private projection** (`dirgha.job-private.v1`) carries the full document
  and names every field the public view redacts.
- `publicJobId` derives the public identifier from the job digest so the same
  job always maps to the same public id.
- `canPublishPublicly` requires `discovery.visibility === "public"` and a
  `public_summary_ref`.

## 5. Lifecycle and the service contract

`src/jobs/service.ts` defines the Abundance §2.4 service contract and a local
simulated implementation (`InMemoryJobsService`, file-backed when a state path
is given). `src/jobs/client.ts` implements the same contract over HTTP.

State is tracked on separate axes so a UI never infers one from another:

- `job_state`: `draft`, `published`, `accepted`, `funding_pending`, `funded`,
  `active`, `milestone_submitted`, `review`, `release_pending`, `completed`,
  `changes_requested`, `disputed`, `resolution_pending`, `closed`, `cancelled`,
  `funding_failed`, `review_overdue`, `unknown`
- `funds_state`: `unfunded`, `funding_pending`, `reserved`, `release_pending`,
  `released`, `refunded`, `funding_failed`, `unknown`
- `execution_state`: `not_started`, `in_progress`, `delivered`, `verified`,
  `rejected`, `disputed`, `completed`, `failed`
- `external_state`: `not_applicable`, `pending`, `confirmed`, `failed`,
  `simulated_confirmed`
- `operation_status`: `completed`, `pending`, `failed`, `refused`

Routes (HTTP client and mock service):

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/v1/jobs` | Create a job from a validated `dirgha.job.v1` document |
| `POST` | `/api/v1/jobs/{job}/publish` | Publish to invite-only or public discovery |
| `GET` | `/api/v1/jobs` | Role-scoped order list |
| `GET` | `/api/v1/public/jobs` | Public discovery directory (public projection only) |
| `GET` | `/api/v1/jobs/{job}` | Order view: progress, funds, approvals, milestones, next actions |
| `POST` | `/api/v1/jobs/{job}/bids` | Submit a fixed-price bid |
| `POST` | `/api/v1/jobs/{job}/bids/{bid}/accept` | Accept a bid; returns `funding_required` |
| `POST` | `/api/v1/jobs/{job}/fund` | Request escrow reservation; never bypasses approvals |
| `POST` | `/api/v1/jobs/{job}/deliveries` | Submit a delivery with a signed `job.execution` receipt |
| `POST` | `/api/v1/jobs/{job}/milestones/{ms}/verify` | Submit a signed `job.verification` receipt |
| `POST` | `/api/v1/jobs/{job}/milestones/{ms}/release` | Release a verified milestone |
| `POST` | `/api/v1/jobs/{job}/milestones/{ms}/dispute` | Freeze only the affected milestone |
| `POST` | `/api/v1/jobs/{job}/milestones/{ms}/refund` | Refund the affected milestone |
| `GET` | `/api/v1/jobs/{job}/receipts` | Joined order, execution, verification, spend and external refs |
| `GET` | `/api/v1/workers` | Worker directory with hard-filter reasons |
| `GET` | `/api/v1/workers/{worker}` | Worker profile, responsible principal, credentials, reputation |
| `GET` | `/api/v1/workers/{worker}/reputation` | Contextual counts; never a universal trust score |
| `GET` | `/api/v1/wallet/balance` | Available, reserved, pending, currency, as-of, external state |
| `GET` | `/api/v1/wallet/caps` | Caps and policy revisions |
| `POST` | `/api/v1/wallet/caps` | Propose a cap change (requires approval) |
| `GET` | `/api/v1/wallet/approvals` | Approval queue |
| `POST` | `/api/v1/wallet/approvals/{id}/approve` | Approve a pending request |
| `POST` | `/api/v1/wallet/approvals/{id}/deny` | Deny a pending request |

Mutations carry an `Idempotency-Key`; the HTTP client also sends
`X-Dirgha-Actor` and `X-Dirgha-Expected-Revision`. A stale revision is refused
with `revision_conflict`; a repeated idempotency key returns the recorded
response. `reconcileOperation` resolves an operation whose external rail state
is still pending without pretending a distributed transaction.

The local simulated adapter seeds synthetic workers across all five party
types, a synthetic wallet (`wal_workshop_coop`) and an approval threshold, and
supports three rail modes through `DIRGHA_JOBS_MOCK_RAIL`: `simulated`
(default), `pending` (external state stays pending) and `failed` (rail
failure). It never contacts a network.

## 6. Receipts and payment separation

`src/jobs/evidence.ts` defines two canonical receipt kinds, registered in
`src/receipts/kinds.ts` and mirrored in `crates/dirgha-core/src/receipt_kind.rs`:

- **`job.execution`** (`dirgha.job.execution-receipt/v1`) — signed by the
  worker: job id, milestone, terms digest, worker principal and party type,
  authorized tools, limits, artifact digest/bytes/files, result, start and end
  times.
- **`job.verification`** (`dirgha.job.verification-receipt/v1`) — signed by the
  verifier: job id, milestone, terms digest, execution receipt digest,
  decision, verifier principal, reasons, evidence refs and verification time.

Both payloads are closed allowlists; `buildJobExecutionReceipt`,
`buildJobVerificationReceipt`, `validateJobExecutionPayload`,
`validateJobVerificationPayload` and `jobReceiptDigest` are exported from
`src/jobs/index.ts`. `dirgha receipt verify` (and its `dirgha receipts verify`
alias) verifies them offline and reports `kind: "job.execution"` or
`"job.verification"` with a kind summary.

Payment is separate from execution. `PaymentReceiptRef` records a payment
receipt reference; `isJobPaid` and `isMilestonePaid` are true only when
`funds_state === "released"`, the rail state is authorized, and a `payment.*`
receipt is present. `jobPaymentStatus` reports `paid`, `pending`, `failed`,
`refunded` or `unpaid` from those fields, so a delivered artifact never reads
as paid.

`src/jobs/bundle.ts` writes a deterministic stored ZIP with `job.json`,
`public-view.json`, `receipts.json` and `manifest.json`. The manifest records
`keys_included: false` and `private_inputs_included: false`; no signing keys
or private inputs are included.

## 7. CLI

Four subcommands are registered in `src/cli/subcommands/index.ts` and listed in
`dirgha --help`:

```bash
dirgha jobs post draft.json --publish --yes --json
dirgha jobs list --role buying --json
dirgha jobs show <job> --receipts --json
dirgha jobs bid <job> --price 250.00 --currency usd_cents --worker principal_worker_01 --json
dirgha jobs accept <job> --bid <bid> --yes --json
dirgha jobs fund <job> --yes --json
dirgha jobs deliver <job> --milestone ms_1 --artifact ./out.bin --json
dirgha jobs verify <job> --milestone ms_1 --decision accepted --reason artifact_digest_matches --json
dirgha jobs pay <job> --milestone ms_1 --yes --json
dirgha jobs dispute <job> --milestone ms_1 --reason "artifact mismatch" --json

dirgha wallet balance --json
dirgha wallet caps --set caps.json --json
dirgha wallet approvals --approve <approval> --json

dirgha market workers --party agent --capability compute.gpu.batch-inference --jurisdiction NL --json
dirgha market providers --kind compute --json
dirgha market worker show worker_agent_nl_01 --json
dirgha market reputation worker_agent_nl_01 --json

dirgha receipts list --job <job> --json
dirgha receipts verify --in receipt.json --trust-store trust.json --json
dirgha receipts export <job> --out bundle.zip --json
```

Every command supports `--json` (one JSON envelope line) and `--help`.
`--dry-run` validates and prints the intended request without mutating state.
`--yes` is required for publish, accept, fund and pay; without it the command
exits `3` with `APPROVAL_REQUIRED`.

| Exit code | Meaning |
|---|---|
| `0` | Completed |
| `1` | Refused or failed (service refusal, verification failure, not found) |
| `2` | Usage error (unknown option, missing argument, invalid value) |
| `3` | Pending or approval required (`NEEDS_APPROVAL` is not success) |

Environment: `DIRGHA_ABUNDANCE_URL` selects the HTTP service (with
`DIRGHA_ABUNDANCE_TOKEN` when set); when unset the local simulated adapter is
used. `DIRGHA_JOBS_STATE` (or `--state`) sets the mock state file,
`DIRGHA_JOBS_MOCK_RAIL` selects `simulated`, `pending` or `failed`,
`DIRGHA_ACTOR` sets the actor principal, and `DIRGHA_JOBS_SIGNING_KEY` or
`DIRGHA_JOBS_KEY_DIR` locates the Ed25519 key used for execution and
verification receipts (created once with mode 0600 when absent).

`dirgha receipt verify` remains the canonical verification entry point;
`dirgha receipts verify` delegates to it.

## 8. Golden vectors and tests

`src/jobs/vectors/job-v1-vectors.json` freezes:

- the valid job document, its canonical form, terms digest and public
  projection;
- the GPU job document, its digest, the adapter context and the adapted job
  digest;
- invalid mutations (each expected to be rejected) and exact price parsing
  vectors.

Tests:

- `src/jobs/__tests__/schema.test.ts` — closed allowlist, bounds, zero rake,
  freshness, revision chain
- `src/jobs/__tests__/gpu-adapter.test.ts` — lossless round-trip and fail-closed
  reverse mapping
- `src/jobs/__tests__/projections.test.ts` — public allowlist and private
  redaction list
- `src/jobs/__tests__/evidence.test.ts` — execution/verification receipts and
  payment separation
- `src/jobs/__tests__/matching.test.ts` — deterministic hard filters and
  provider projection
- `src/jobs/__tests__/service.test.ts` — lifecycle, approvals, idempotency,
  disputes, refunds, reconciliation
- `src/jobs/__tests__/client.test.ts` — HTTP contract with a stub fetch
- `src/jobs/__tests__/bundle.test.ts` — deterministic ZIP and manifest
- `src/cli/subcommands/__tests__/jobs.test.ts`, `wallet.test.ts`,
  `market.test.ts`, `receipts.test.ts` — in-process CLI flows
- `src/receipts/__tests__/kind-binding-vectors.test.ts` and
  `crates/dirgha-core/tests/receipt_kind_vectors.rs` — cross-language
  kind-binding corpus including `job.execution` and `job.verification`

## 9. Limits in this phase

- The local adapter is simulated; no real rail, escrow account or settlement
  is contacted.
- The HTTP client targets the Abundance `/api/v1` contract; it is tested
  against a stub fetch, not a live service.
- `dirgha market providers` projects the existing GPU provider registry for
  `--kind compute`; other provider kinds are refused in v1.
- Matching is deterministic hard filtering with named refusal reasons; there
  is no model score and no universal trust score.
- The desktop and web screens are not part of this change; the CLI and service
  contract are the surface.
