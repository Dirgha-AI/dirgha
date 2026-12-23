# Dirgha Approvals (UN4)

One approval center for every Dirgha surface and module. A single canonical
record model is shared by the CLI, the control-plane API, desktop/web console,
Mail and Health (Sancho) adapters; every decision is audited and tamper-evident.

## Canonical model

`dirgha.approval/v1` (`src/approvals/model.ts`):

| Field | Meaning |
|---|---|
| `id`, `workspaceId` | approval id and workspace/tenant |
| `kind` | `tool_action`, `spend`, `mail_send`, `release`, `policy_override`, `data_export`, `other` |
| `requester` | `{ id, kind: agent\|avatar\|user\|module, label? }` |
| `action` | `{ tool, action, target, inputDigest, s2ActionHash? }` — `inputDigest` binds the exact input; `s2ActionHash` is the exact S2 ticket digest recorded at request time so signed votes verify without retaining the payload |
| `resource` | `{ summary, diffRef, contextRef }` — what is being touched and where the diff/context lives |
| `riskLevel` | `low`, `medium`, `high`, `critical` |
| `stepUp` | `{ required, methods[] }` — e.g. `webauthn`, `totp`, signed ticket |
| `ttlSeconds`, `createdAt`, `expiresAt` | bounded decision window (max 3600s); also the quorum window |
| `status` | `pending`, `approved`, `denied`, `expired`, `cancelled` |
| `decision` | `{ outcome: approve\|deny, decidedBy, decidedAt, reason, idempotencyKey, stepUp: {verified, method, proofDigest}, signature, ticket? }` — set only when the record is terminal |
| `quorum` | `{ m, n }` or `null` — m-of-n policy for this record; absent/`null` is the historic single-approver path |
| `votes` | collected quorum votes, oldest first (empty on the single-approver path) |
| `cancelled` | `{ cancelledBy, cancelledAt, reason, idempotencyKey }` |
| `auditRef`, `receiptRef` | pointers to the append-only audit entry and decision receipt |

The control-plane keeps its historical `status` wire values (`refused`,
`expired_unowned`) for existing clients and exposes `canonicalStatus`
(`denied`, `expired`, `cancelled`, ...) plus the canonical fields on every DTO.

### State rules

- **Expiry**: a pending approval whose `expiresAt <= now` is reported `expired`;
  an expired approval can never be approved or denied (HTTP 410).
- **Deny wins**: a denied approval is terminal; a later approve returns a
  conflict and leaves the record denied.
- **Idempotent double-decide**: replaying the same decision with the same
  `idempotencyKey` (and same decider) returns the prior result with
  `idempotent: true` and writes no second audit entry. A different key on a
  closed approval is a conflict.
- **Step-up**: when `stepUp.required` is true, an approve decision must carry
  `{ method, proof }` accepted by the `StepUpVerifier` hook. Two verification
  paths exist:
  - **`totp` is built in.** With no verifier injected, a proof whose method is
    `totp` is checked by `packages/control-plane/src/approvals/totp-stepup.ts`
    against the deciding user's enrolled TOTP secret (sealed under
    `DIRGHA_MASTER_KEY`), at the request clock, with the same +/-1 step window
    as login (RFC 6238, 6 digits, 30 s). The proof must be exactly the 6-digit
    code; the record's own `stepUp.methods` allowlist is enforced first. It
    works on the record's own `stepUp.required` path, on the configured
    high-risk step-up path and on quorum votes; the verified proof is persisted
    on the vote and/or the decision. A missing secret, an unactivated
    authenticator, a missing master key, an unreadable secret, a malformed,
    wrong, expired or replayed code is `403 step_up_required` with a named
    `reason` (`totp_code_invalid`, `totp_not_enrolled`, `totp_not_active`,
    `totp_code_shape_invalid`, `totp_master_key_missing`,
    `totp_secret_unreadable`, `totp_code_replayed`,
    `totp_method_not_allowed`) and writes no decision, vote or audit row. The
    raw code is never logged or persisted; only its SHA-256 `proofDigest` is
    stored. Failed proofs also feed the durable per-user step-up lockout
    described in "Approval step-up proof lockout" below.
  - **Replay is enforced with the existing per-user high-water mark.**
    `user_mfa.last_used_step` is shared with login MFA and the session step-up:
    a code is accepted only when its matched step is strictly greater than the
    stored mark, and the mark advances on acceptance. A code spent at login,
    at session step-up or on an earlier decision cannot be replayed for a
    decision in the same 30 s step (and vice versa). The mark is monotonic for
    the lifetime of the secret; re-enrolling resets it with the new secret. A
    code that verifies but whose decision later fails in the same request is
    spent: that is the fail-closed direction, and one code never verifies two
    decisions.
  - **Every other method keeps the historical presence/shape check**: a method
    listed on the request and a proof string of at least 8 characters. That is
    not a second factor. `webauthn` is covered by the in-tree assertion
    verifier when `DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1`; the control plane then
    injects a composed verifier that keeps the built-in RFC 6238 check for
    `totp`. A deployment can still inject its own verifier
    (`createApp({ stepUpVerifier })`) for signed tickets or another scheme; an
    injected verifier owns proof verification for every method, including
    `totp`, and must return literal
    `true` for every approval that requires step-up. A missing proof,
    rejection, throw or non-boolean refuses with `403 step_up_required`
    (`reason` names which). Only a SHA-256 `proofDigest` is stored, never the
    proof. Injection composes with, and never replaces, the session requirement
    below: the session step-up is checked first. The local store additionally requires a persisted grant for the
  high-risk kinds below; see "Local step-up re-authentication". Independently,
  the control-plane refuses an approve decision on a `high`/`critical` record
  unless the deciding browser session re-authenticated within
  `DIRGHA_APPROVAL_STEP_UP_TTL_SECONDS` (default 300 s); deny decisions are
  never blocked. The session step-up accepts the account password or a TOTP
  code from an enrolled authenticator; invalid TOTP codes count toward lockout,
  and an account without TOTP is refused with `400 totp_not_enrolled`.
- **Cancellation**: only a pending approval can be cancelled; cancellation is
  idempotent by key and terminal.

### m-of-n quorum

A record requested with `quorum: { m, n }` (CLI: `--quorum=2-of-3`) collects
votes instead of closing on the first approve:

- an approve is a **vote**: it is appended to `votes`, the record stays
  `pending`, and nothing proceeds until the quorum verifier accepts `m`
  distinct signed votes;
- the verifier is `verifyUnifiedApproval` (`src/safety/approval-contract.ts`)
  bridged by `createS2QuorumVerifier` (`src/approvals/quorum.ts`): each vote
  carries an S2 ticket, tickets must bind the record's `s2ActionHash`, approver
  ids and keys must be distinct and registered, the requester and the agent's
  own key are excluded, and the record's TTL is the approval window;
- **deny wins**: a deny is terminal immediately, even after other votes;
- **one approver, one vote**: a second approve from the same approver is
  refused (`duplicate_approver`); replaying the same idempotency key is
  idempotent;
- **expired/cancelled clears**: once the window closes or the record is
  cancelled no vote can complete it;
- a vote that does not count (unregistered approver, wrong digest, duplicate
  key, replay, window closed) is refused and not persisted;
- **one ticket, one vote, ever**: a verified S2 ticket nonce is single-use
  across every approval, not just within one. Each counted vote persists the
  exact ticket inside the hash-chained decision event, so the local store's log
  is the nonce ledger: before appending a vote it rebuilds the spent-nonce set
  and refuses a replay with `ticket_replayed` (the control plane's reason is the
  same). The refusal survives a restart, no secret key material is stored, and
  a ticket on a deny or on the single-approver path is never verified and never
  spends a nonce. A malformed ticket in the log or a duplicated nonce fails
  closed;
- without a configured verifier a quorum record stays pending (fail closed).

`dirgha approvals approve <id> --ticket=<s2-ticket.json>
--trusted-approvers=<registrations.json>` casts a signed vote; the
registrations file is a JSON array of `{ approverId, publicKeyPem }`. The
interactive TUI prompt is quorum-backed when configured (below): it creates
the same canonical record and the terminal can only deny; distinct approvers
vote from their own sessions. The SDK gate's `approvals` option uses the same
canonical records and takes the quorum path described below.

## Local step-up re-authentication

The local CLI has no password or keychain to re-enter, so the runtime does not
pretend to perform password authentication. `dirgha approvals step-up` records
an explicit confirmation instead:

- at least one of `spend`, `release`, `policy_override`, `data_export`
  (`DIRGHA_APPROVAL_STEP_UP_KINDS`) always requires a fresh grant before an
  **approve**; the record's own `stepUp.required` is still honoured;
- `DIRGHA_APPROVAL_STEP_UP_KINDS=none` is the only way to disable kind-based
  enforcement, and must be the whole value; unknown tokens never weaken the
  default set;
- `dirgha approvals step-up --for=<id> --confirm` binds the grant to that
  approval's exact action digest (approval id, tool, action, target,
  `inputDigest`, `s2ActionHash`); without `--for` a short session grant is
  recorded and is reusable only by the same operator within its TTL;
- TTL defaults to **300s** (`DIRGHA_APPROVAL_STEP_UP_TTL`, 1-3600s); an invalid
  value falls back to 300s; the method allowlist defaults to `local-confirm`
  (`DIRGHA_APPROVAL_STEP_UP_METHODS` adds methods, never removes it);
- grants are appended to `~/.dirgha/approvals/step-up.jsonl` and signed with a
  per-store HMAC key (`step-up.key`, mode 0600, generated on first use); an
  edited grant or a missing key is unusable (fail closed), and grants survive a
  restart until they expire;
- an approve from a different operator, for a different approval, or after the
  TTL is refused with `step_up_required`; the record stays pending and no
  approval audit entry is written;
- **deny is unchanged**: a deny never needs a step-up, and deny-wins still
  applies. Non-high-risk kinds are unchanged;
- this binds integrity to the local store and OS operator, not to a second
  person: anyone who can read the key file already has the account that can run
  `dirgha approvals`. On the control plane, TOTP and WebAuthn (passkeys, env-gated) are
  built-in approval proof verifiers and session step-up methods.

`DIRGHA_APPROVALS_DIR` overrides the local approvals directory (used by tests).

## Store and API

- **Local store** (`src/approvals/store.ts`): append-only hash-chained JSONL at
  `~/.dirgha/approvals/queue.jsonl`. Each line records `seq`, `prevHash`,
  `hash`; `verify()` detects edits, deletions and malformed lines offline, and
  also reports a double-spent S2 ticket nonce (`verifyNonceLedger()` checks the
  nonce ledger alone).
- **Control-plane** (`packages/control-plane/src/approvals/`): SQLite approvals
  table extended with canonical fields, idempotency/step-up/cancellation
  columns, per-record `record_digest`, and an append-only `approval_audit`
  table with update/delete triggers and a per-workspace hash chain.

HTTP endpoints:

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/v1/approvals` | request; accepts canonical fields and `stepUp` |
| `GET` | `/api/v1/approvals?workspaceId=…` | list; filters `status`, `kind` (canonical statuses accepted) |
| `GET` | `/api/v1/approvals/:id` | one record |
| `POST` | `/api/v1/approvals/:id/decide` | `decision: approve\|deny\|refuse`, `reason`/`note`, `idempotencyKey`, `stepUp` |
| `POST` | `/api/v1/approvals/:id/cancel` | cancel pending; `idempotencyKey` |
| `GET` | `/api/v1/approvals/verify?workspaceId=…` | verifies record digests and audit hash chain |

## Adapter contract

`src/approvals/adapters.ts` defines `ApprovalQueueAdapter` with `list`, `get`,
`request`, `decide`, `cancel`, `verify`. Every surface uses the same contract:

- `createLocalApprovalAdapter(store, surface)` — CLI/local queue.
- `createHttpApprovalAdapter({ baseUrl, token, workspaceId, surface })` —
  control-plane queue.
- `createSurfaceAdapters(base)` — binds `desktop`, `web`, `cli`, `mail`,
  `sancho` and `mobile` surfaces to one backing queue so all of them read and
  decide the same records.
- `mailSendApprovalInput(...)` and `sanchoTwoStepApprovalInput(...)` map module
  requests into the canonical record shape (resource `contextRef` carries the
  Mail message id or Health brief ref; Health defaults to step-up required).

### Mobile surface

`mobile/src/approvals/control-plane-api.ts` is the concrete bridge between the
mobile round-trip's injectable `ApprovalApi` and the canonical control-plane
approval endpoints. It supports an injected `fetchImpl`, clock, `baseUrl`,
`workspaceId` and bearer token, and maps:

- canonical record fields (`id`, `workspaceId`, `action.tool/action/target`,
  `resource.summary`, `requestedAt`/`createdAt`, `expiresAt`,
  `action.inputDigest`/`hostDigest`, `decision.decidedAt/decidedBy`,
  `quorum`, `votes`) onto the mobile `ApprovalSummary`; absent fields stay
  absent and a pending record past `expiresAt` is reported `expired`;
- HTTP outcomes: `200` (and quorum `202`) → `ok`, `401` → `unauthorized`,
  `404` → `not_found`, `409` → `conflict` with a refreshed approval, `410` →
  `expired`, transport failure → `offline`, anything else → `error` with a
  retryable flag (`408`/`425`/`429`/`5xx` retryable);
- `idempotencyKey` verbatim and the mobile `baseVersion` before a decision.
  `baseVersion` is the server's `version` field whenever the DTO carries one,
  and only falls back to `action.inputDigest`/`hostDigest` for a server that
  does not send it. The control-plane decide route also enforces `baseVersion`
  atomically (see "Control plane baseVersion compare-and-set" below), so the
  bridge's pre-flight check is not the only guard.

The mobile sheet renders `cancelled` as its own terminal state: the title,
live message and described hint say the record was withdrawn, both actions stay
in the DOM with `aria-disabled="true"`, no two-step confirm is armed and no
decision is sent. A cancelled record is never relabelled denied or expired. The
bearer token is only placed in the request header and is never logged or
included in an error message.

### Adapter approval-request wiring

The Pay and Mail adapters consume an already-approved record; they do not
create one. `src/approvals/request-binding.ts` is the shared binder that
persists an adapter's exact `RequestApprovalInput` and returns the bound ids
(`approvalId`, `actionDigest`, `intentDigest`, `expiresAt`). Two thin callers
use it, so a caller can go from an intent to an approvable record without
duplicating digest logic:

- `requestPayApproval(intent, { approvals, policy?, quorum?, now? })` in
  `src/pay/approval-request.ts` builds the canonical `spend` request with the
  adapter's own `spendApprovalInput`/`spendPolicyForAmount` (amount-based risk
  escalation and step-up), persists it and returns the approval id.
  `spend` is a default high-risk kind, so an approve needs a fresh step-up
  grant (see above) before `createSpendAdapter(...).run(intent, { approvalId })`
  will accept it.
- `requestMailApproval(intent, { approvals, policy?, quorum?, now? })` in
  `src/mail/approval-request.ts` does the same for `mail_send`, binding the
  exact recipient, subject, body and attachment digests the adapter verifies.

Both return `AdapterApprovalRequestError` codes `invalid_intent`,
`invalid_quorum` or `request_rejected` and create nothing on refusal. Quorum
(`m`-of-`n`) is passed through unchanged; the store's configured quorum
verifier counts the signed votes. Full create → approve → execute → offline
receipt-verification flows live in
`src/pay/__tests__/approval-wiring.test.ts` and
`src/mail/__tests__/approval-wiring.test.ts`.

## CLI

```sh
dirgha approvals list [--status=pending] [--kind=spend] [--json]
dirgha approvals show <id> [--json]
dirgha approvals request --kind=spend --tool=pay --action=charge \
  --target=card --summary="Spend $20" [--quorum=2-of-3] [--json]
dirgha approvals approve <id> --reason="ok" --idempotency-key=k1 [--step-up=webauthn:<proof>] \
  [--ticket=<s2-ticket.json>] [--trusted-approvers=<registrations.json>] [--json]
dirgha approvals step-up [--for=<id>] [--operator=<id>] [--method=local-confirm] [--ttl=<seconds>] --confirm [--json]
dirgha approvals deny <id> --reason="no" [--json]       # alias: refuse
dirgha approvals cancel <id> --reason="withdrawn" [--json]
dirgha approvals wait <id> [--timeout=<ms>] [--poll=<ms>] [--json]
dirgha approvals verify [--json]
```

Remote mode uses `--url`, `--token`, `--workspace` or
`DIRGHA_CONTROL_PLANE_URL`, `DIRGHA_CONTROL_PLANE_TOKEN`,
`DIRGHA_WORKSPACE_ID`. Non-zero exit codes report honest failure states
(`expired`, `denied_wins`, `step_up_required`, tampered log) with JSON when
`--json` is set.

## Audit

Every decision (approve, deny, cancel, expiry on decide) writes an append-only
entry through the existing CLI audit writer (`src/audit/writer.ts`,
`~/.dirgha/audit/events.jsonl`) or the control-plane `approval_audit` table.
Secrets (tokens, keys, passwords, bearer values, step-up proofs) are redacted
before the entry is stored. Idempotent replays do not duplicate audit entries.

## Wait/signal boundary

`src/approvals/wait.ts` defines a clean `ApprovalWaiter` interface
(`wait(approvalId, { timeoutMs, pollIntervalMs, signal })`) plus two
implementations over any `ApprovalReader`:

- `createPollingApprovalWaiter` — plain polling until a terminal status.
- `createDurableApprovalWaiter` — restart-safe: state lives in the persisted
  record (the JSONL store), not in the waiting process, so votes cast before a
  restart still count. It honours expiry even when the reader forgets to apply
  it, never treats a pending/partial quorum as approved, re-verifies an
  `approved` quorum record before reporting it, and fails closed
  (`unverified`) on a store read error (ADR-0002: unknown is not pending).
  `dirgha approvals wait <id>` exposes it on the CLI; only a trusted terminal
  approval exits 0.

Neither waiter depends on the durable runner wait/signal primitive (DI1); a
durable-runner adapter can implement the same interface.

## SDK gate quorum (implemented)

`DirghaGateOptions.approvals` gives the SDK gate the canonical approval path:

- an irreversible action in strict mode creates a `tool_action` record whose
  `action.input` is the same `{ tool, args }` payload the gate digests, so
  `record.action.inputDigest` equals `computeActionDigest(tool, args)` and
  `record.action.s2ActionHash` is the exact ticket binding. Approvers mint S2
  tickets with `computeActionHash(tool, { tool, args })`;
- `store` may be a `LocalApprovalStore` or a durable queue adapter; `quorum`
  stores `{ m, n }` on the request; `verifyQuorum` re-verifies the persisted
  votes; `waiter` defaults to the durable polling waiter;
- after the wait the gate re-reads the record from the store, checks the tool,
  digest and quorum binding, requires `m` distinct signed approvers and runs
  the verifier itself. A waiter return value is never proof;
- `timeout`, `aborted`, `denied`, `expired`, `cancelled`, `unverified` and
  request failures fail closed with that exact `approvalStatus`; only a
  terminal `approved` record with verified votes is allowed;
- `approvalId` resumes an existing record after a restart; votes live in the
  store, not in the process;
- when `approvals` is configured, `onApprovalRequest` is not consulted: a
  boolean callback cannot stand in for quorum. Without `approvals` the
  historic single-approver behaviour is unchanged.

`computeActionDigest` now hashes RFC 8785 JCS of `{ tool, args }` (previously
top-level-sorted `JSON.stringify`, which diverged for nested keys and
control/unicode content). Digests persisted by older SDK versions will not
match; no SDK-persisted digest is compared across upgrades.

## Interactive TUI prompt quorum (implemented)

`createInkApprovalBus` (the Ink TUI prompt, `src/tui/ink/ink-approval-bus.ts`
with `<ApprovalPrompt>`) and the readline fallback `createTuiApprovalBus`
(`src/tui/approval.ts`) accept an optional `approvals` configuration built by
`tuiApprovalsFromConfig` (`src/tui/approval-quorum-config.ts`):

- opt in with `approvalQuorum` (e.g. `2-of-3`), `approvalApprovers` (a
  registrations JSON file of `{ approverId, publicKeyPem }`) and optionally
  `approvalTtlSeconds` (1-3600, default 900); the environment equivalents are
  `DIRGHA_APPROVAL_QUORUM`, `DIRGHA_APPROVAL_APPROVERS` and
  `DIRGHA_APPROVAL_TTL_SECONDS`, and the store is the local approvals
  directory (`DIRGHA_APPROVALS_DIR`). A misconfiguration fails closed with a
  reason; it never falls back to the weaker keypress path;
- each prompt creates (or resumes an existing `approvalId`) a canonical
  `tool_action` record whose `action.input` is the exact `{ tool, args }` the
  kernel is about to run, so `action.inputDigest` is SHA-256 over RFC 8785 JCS
  of that payload and `action.s2ActionHash` is the exact ticket binding
  (`computeActionHash(tool, { tool, args })`);
- **the keypress can only deny.** `n`/`d`, Enter and Escape settle deny
  immediately (the local deny is cast to the store best effort, and a deny is
  always safe even if the record was approved concurrently); `y`/`a` are
  ignored and the prompt keeps waiting. There is no local approve, and
  `approve_session` never allowlists a tool on this path;
- **quorum progress is live in the Ink prompt, and display-only.** While the
  prompt is open it subscribes to `session.subscribe(listener)` in
  `src/tui/approval-quorum.ts`; the session re-reads the record every
  `progressIntervalMs` (defaults to `pollIntervalMs` when set, otherwise
  1000 ms; floored at 10 ms) and republishes `{ required, met, approvers }`
  only when it changed. Observation starts on the first subscriber, stops
  when the durable wait settles, on `deny()`, on `abort()`, when the record
  reaches a terminal state, or when the record no longer binds the same
  tool/input digest. The session also stops polling when the last subscriber
  unsubscribes. A transient `store.get` failure keeps the last good snapshot
  and a listener exception is swallowed, so a timer never rejects or breaks
  the prompt. None of this can approve: `verifyLatest` still re-reads the
  persisted record and independently verifies binding and quorum, and the
  waiter remains authoritative;
- the readline fallback (`src/tui/approval.ts`) deliberately does **not**
  refresh progress. It owns stdout/stdin in raw or line mode, so rewriting
  the pending `> ` line from a timer would interleave with the keypress read
  and corrupt terminal output; it prints the opening count and still settles
  from the persisted record. The Ink prompt is the live view;
- the action proceeds only when the durable waiter (`ApprovalWaiter`) sees the
  persisted record terminal `approved` **and** the prompt re-reads it and
  verifies the tool/digest/S2/quorum binding itself, `m` distinct signed
  approvers, and the configured quorum verifier - a waiter return value is
  never proof;
- fail closed with an honest non-grant on invalid quorum configuration, a
  missing verifier, a missing tool input, request failure, binding mismatch,
  timeout, abort, deny, expiry, cancellation or an unverified quorum. The wait
  is bounded by the record's remaining TTL (or an explicit timeout);
- votes live in the store, so a restart (a new bus over the same directory,
  reattached with `approvalId`) sees earlier votes and can complete the
  quorum. Without `approvals` the single-approver keypress prompt is
  unchanged, including its 45 s timeout to deny.

## Remaining UN4 follow-ups

- Wire the **web** approval center UI to render canonical fields. The desktop
  approval center is done (below); the web console still renders the historic
  wire summary.
- The local step-up grant is explicit local confirmation signed by a per-store
  key, not user authentication. On the control plane, TOTP and **WebAuthn**
  (passkey, env-gated) proof verification are built in for approval decisions
  (above); there is no passkey sign-in, no attestation trust and no browser
  authenticator in CI.
- Enforce step-up grants on the control-plane queue: this change covers the
  TypeScript local store only.
- Enforce S2 ticket verification on the control-plane HTTP queue: implemented
  for quorum approve votes when an approver ring is configured (below);
  without a ring the vote is server-signed by the workspace key and no
  approver ticket is verified.
- Mobile surface adapter wiring is implemented
  (`mobile/src/approvals/control-plane-api.ts`, above), and the sheet renders a
  terminal `cancelled` record (approve/deny disabled, nothing sent). The
  control-plane decide route enforces an atomic `baseVersion`
  compare-and-set (below), and the bridge prefers the DTO's `version` field.

## Control plane baseVersion compare-and-set (implemented)

`POST /api/v1/approvals/:id/decide` accepts an optional `baseVersion`
(`packages/control-plane/src/approvals/service.ts`,
`packages/control-plane/src/approvals/routes.ts`). Omitted or `null` keeps the
previous decide behaviour exactly. A non-string or blank value is `400
invalid_request`. When present it must equal the record's version at decision
time, otherwise the request is `409 approval_changed` with
`details.reason = "approval_changed"` and the current approval DTO hoisted to
the top level of the body (the shape the mobile bridge reads on a 409); the
refused request changes nothing: no status, vote, audit entry or receipt.

The version is a deterministic SHA-256 hex digest, RFC 8785 canonical JSON:

```
sha256(JCS({
  v: 1,
  record: approvalRecordDigest(row),
  votes: [{ id, approverId, decision, votedAt, signature, idempotencyKey }],
}))
```

`approvalRecordDigest` covers every mutable approval column (status, decision
fields, cancellation fields, audit/receipt refs, ...), so a decision, deny or
cancel changes the version; votes are hashed in ledger order, so a quorum vote
changes it too. `quorum_m`/`quorum_n`, notification delivery status and time
(`secondsRemaining`) are outside the digest: identical persisted state yields
an identical version. Every approval DTO carries `version`, and the approvals
endpoints serialize quorum records with their full vote ledger so the value is
the same from the list, the record read and every event.

Semantics on both the single-approver and quorum paths:

- the check runs before any write and is repeated as the first statement of
  the `BEGIN IMMEDIATE` write transaction (no await in between), so two
  concurrent decides on the same `baseVersion` produce exactly one decision,
  one audit entry and a 409 for the loser;
- an idempotent replay (same idempotency key, same decider, same outcome; for
  quorum, the approver's own recorded vote key) stays idempotent and is not
  turned into a 409 by the version its own success produced;
- the same old `baseVersion` with a new idempotency key, after another
  approver's vote, after a deny or after a cancel is a 409;
- an expired record still reports `410 gone` (terminal) before the
  compare-and-set is considered.

Remaining limit: a client that omits `baseVersion` keeps the historic
behaviour (two concurrent decisions can both append audit entries and run the
appliers even though only one decision is persisted), and the version covers
the approval row plus its votes, not the applied side effects
(Captain/relay/budget appliers) that run after the transaction.

## Approval step-up proof lockout (implemented)

Brute-forcing a 6-digit approval step-up proof is rate-limited durably on
`POST /api/v1/approvals/:id/decide` (route
`packages/control-plane/src/approvals/routes.ts`) and in `decideApproval`
(`packages/control-plane/src/approvals/service.ts`), through
`packages/control-plane/src/approvals/stepup-lockout.ts`. It reuses
`LoginLockout` + `repositoryLoginLockoutStore` and the existing SQLite
`login_lockouts` table.

**Bucket key and isolation.** One bucket per deciding user:
`approval-stepup:<userId>` (for example `approval-stepup:usr_...`). It is a
distinct namespace from login's `email:<normalized>` and `ip:<address>`
buckets, so failed approval proofs never lock out password/TOTP login or
`POST /api/v1/auth/step-up`, and failed logins do not silently consume the
approval proof budget. There is deliberately no approval IP bucket: deciding an
approval already requires an authenticated identity, the user id is available
before verification, and a shared/NAT address must not let one account's
failures lock another account out.

**Configuration.** Approval step-up lockout reads the same `config.loginLockout`
values as login lockout (environment variables in
`packages/control-plane/src/config.ts`):

| Variable | Default | Use for approval step-up proofs |
|---|---|---|
| `DIRGHA_AUTH_LOCKOUT_ENABLED` | `1` | `0` disables both login and approval step-up lockout. |
| `DIRGHA_AUTH_LOCKOUT_EMAIL_LIMIT` | `5` | Per-user failure limit N for the `approval-stepup:<userId>` bucket (`emailLimit`). |
| `DIRGHA_AUTH_LOCKOUT_WINDOW_SECONDS` | `900` | Counting window. |
| `DIRGHA_AUTH_LOCKOUT_LOCKOUT_SECONDS` | `900` | Lockout duration after the Nth failure. |
| `DIRGHA_AUTH_LOCKOUT_IP_LIMIT` | `20` | Not used by approval step-up (no IP bucket). |

**Order and response.** On an approve decision the route first performs the
existing identity/CSRF, approval lookup, workspace role and `assertMayDecide`
checks, then checks the caller's `approval-stepup:<userId>` bucket before any
step-up proof is verified (including before an injected `StepUpVerifier` is
called). The service also checks it before verifying a proof for direct callers.
A locked caller is refused with:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: <seconds>

{"error":{"code":"account_locked","message":"Too many failed approval step-up attempts; try again later","details":{"retryAfterSeconds":<seconds>}}}
```

This is the same `lockoutError` shape as the login lockout. A locked caller is
refused even when supplying a correct TOTP code, the injected verifier is not
called, and no decision, vote, audit row or receipt is written. The Nth failed
proof itself returns the 429 immediately. Once locked, every approve decision by
that user (even one that would otherwise need no proof) is refused until the
lockout expires. Deny decisions are never checked, never blocked, never
incremented and never clear the bucket.

**What counts as a failure.** Only genuine proof verification failures — `403
step_up_required` with `details.reason` in:

- `totp_code_invalid`
- `totp_code_replayed`
- `totp_code_shape_invalid` (malformed proof)
- `proof_rejected`
- `verifier_rejected`
- `verifier_error`

Configuration and state refusals are **not** counted: `totp_method_not_allowed`,
`totp_not_enrolled`, `totp_not_active`, `totp_master_key_missing`,
`totp_secret_unreadable`, `proof_required`, `proof_method_not_allowed`, and the
session step-up reasons (`session_required`, `session_invalid`, `missing`,
`expired`). Other refusals (400/403/404/409/410) also do not count.

**Success and durability.** A successfully verified proof clears (deletes) the
user's approval bucket, including for built-in TOTP, the default proof hook and
an injected verifier. The state is persisted in `login_lockouts`, so it survives
a restart and is pruned by the existing retention sweep once the lockout has
elapsed. If the lockout store cannot be read, the attempt fails closed: `429`
with `Retry-After: 60` and `error.code = "lockout_unavailable"` (same as login).
A store write failure still enforces the in-memory lockout.

**What this does not cover.** It does not change the session step-up endpoint
(`POST /api/v1/auth/step-up`), whose password/TOTP failures stay in the login
`email:`/`ip:` buckets; it does not rate-limit the local CLI approval store; it
has no IP, workspace or per-approval bucket; it has no unlock UI (a workspace
admin or owner can clear a member's login email and approval step-up buckets,
including this bucket, through `POST
/api/v1/workspaces/:workspaceId/lockouts/unlock` as documented in
`packages/control-plane/README.md`); and non-TOTP methods without an injected
verifier remain the historical presence/shape check, not a second factor.

## Desktop approval center canonical rendering (implemented)

`desktop/src/features/controlplane/controlPlaneContract.ts` parses the
canonical fields strictly when present and leaves them absent for a legacy
response (an unknown `riskLevel`/`canonicalStatus`, a malformed `resource`,
`stepUp`, `quorum` or `votes` shape is refused at the boundary).
`ApprovalDrawer.tsx` renders `kind`, `riskLevel`, `canonicalStatus`,
`requester`, `resource.summary`, `resource.diffRef`/`contextRef`,
`stepUp.required`/`methods`, `auditRef`, `receiptRef`, the m-of-n `quorum`
progress with its approver ids, and each persisted `vote` (approver, decision,
note, time, ticket version). Refs are shown short, expand on click and have a
copy button; an absent field reads "not recorded", never an invented value.
The control-plane `toApprovalDto` now serializes `votes` additively from the
same `approval_votes` rows that produce `quorum`, so a count and the votes
behind it always agree. Covered by `ApprovalDrawer.test.tsx`,
`controlPlaneContract.test.ts` and `packages/control-plane/test/
approval-votes-dto.test.ts`; every rendered key is translated in
`desktop/src/app/i18n.zh-CN.ts`.

## Control plane quorum (implemented)

`packages/control-plane/src/approvals/quorum.ts` and the SQLite queue enforce
m-of-n on the HTTP approval flow. A record created with `quorum: { m, n }` (or
`"2-of-3"` over the wire) stores `quorum_m`/`quorum_n`; each approve is a signed
row in the append-only `approval_votes` table keyed by `(approval_id,
approver_id)`, and the record stays `pending` until `m` distinct approvers have
voted approve (HTTP 202 with `quorum.met`). Deny wins and closes the record
immediately. A duplicate approver vote is refused (409) unless the same
idempotency key is replayed; a replayed vote never advances the count, and it
stays idempotent even after another approver has completed the quorum (HTTP 200
with `idempotent: true` and the record's current state, no second vote). Quorum
insert and count run in one SQLite transaction, and progress is read from disk,
so a restart keeps votes and completion. Malformed quorum (`m < 1`, `n < m`,
non-integers) is rejected at intake (400); a malformed stored quorum is refused
at decision time. Records without a quorum keep the single-approver behaviour
unchanged, and the high-risk step-up gate still applies to every approve vote.

When `DIRGHA_APPROVAL_APPROVER_RING` is configured (a JSON array of
`{ approverId, publicKeyPem }`, the same registration shape the local store
takes), `packages/control-plane/src/approvals/ticket.ts` verifies the approver's
S2 ticket on every approve vote, fail closed. Ring `approverId` values are
control-plane user ids; the ticket is the canonical
`lokahi.s2.v1` Ed25519 ticket: the signed bytes are RFC 8785 canonical JSON of
the ticket minus `signature`, the signature is `ed25519:<base64>`, and the key
is identified by `approverKeyFingerprint` (SHA-256 of the SPKI DER key). The
ticket must bind this approval's tool and S2 action digest, its approver must
be the identity casting the vote, and it is verified against only that
approver's registered key. A refusal is `403 vote_ticket_rejected` with a
stable `details.reason` (`ticket_missing`, `ticket_malformed`,
`ticket_signature_missing`, `ticket_signature_malformed`,
`ticket_signature_invalid`, `ticket_action_mismatch`, `ticket_approval_mismatch`,
`ticket_approver_mismatch`, `ticket_approver_not_registered`,
`ticket_key_not_in_ring`, `ticket_expired`, `ticket_future_timestamp`,
`ticket_replayed`, `approver_ring_invalid`). The verified fingerprint, nonce
and ticket version are persisted on the vote (`approver_key_fingerprint`,
`ticket_nonce`, `ticket_version`), and the nonce is a durable one-use ledger
with a unique index: the same ticket cannot count in a second approval, and the
refusal survives a restart. Deny needs no ticket: it is a refusal and closes
the record (deny wins). Without a ring, the historic server-signed vote path is
unchanged: the vote is signed with the workspace key and no approver ticket is
verified. Non-coverage: no in-tree ticket minting UI or client, and
SAML/HA/encryption gaps are unchanged.

The two pure `lokahi.s2.v1` verifiers (`verifyS2ApprovalToken` in
`src/safety/lokahi-conformance.ts` and `verifyVoteTicket` in
`packages/control-plane/src/approvals/ticket.ts`) also have a Rust mirror in
`crates/dirgha-core/src/approval.rs`, pinned to the shared corpus
`src/receipts/vectors/approval-s2-vectors-v1.json`. The approval queue,
persistence, HTTP paths and durable nonce ledger remain TypeScript/Python; see
`docs/architecture/RUST-CONVERSION.md` for the mirrored and not-mirrored
surface.
