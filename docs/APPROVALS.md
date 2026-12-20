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
| `action` | `{ tool, action, target, inputDigest }` — digest binds the exact input |
| `resource` | `{ summary, diffRef, contextRef }` — what is being touched and where the diff/context lives |
| `riskLevel` | `low`, `medium`, `high`, `critical` |
| `stepUp` | `{ required, methods[] }` — e.g. `webauthn`, `totp`, signed ticket |
| `ttlSeconds`, `createdAt`, `expiresAt` | bounded decision window (max 3600s) |
| `status` | `pending`, `approved`, `denied`, `expired`, `cancelled` |
| `decision` | `{ outcome: approve\|deny, decidedBy, decidedAt, reason, idempotencyKey, stepUp: {verified, method, proofDigest}, signature }` |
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
  `{ method, proof }` accepted by the `StepUpVerifier` hook. The default hook
  requires a method listed on the request and a proof string of at least 8
  characters; deployments plug WebAuthn/TOTP/signed-ticket verification into
  the same interface. Only a SHA-256 `proofDigest` is stored, never the proof.
- **Cancellation**: only a pending approval can be cancelled; cancellation is
  idempotent by key and terminal.

## Store and API

- **Local store** (`src/approvals/store.ts`): append-only hash-chained JSONL at
  `~/.dirgha/approvals/queue.jsonl`. Each line records `seq`, `prevHash`,
  `hash`; `verify()` detects edits, deletions and malformed lines offline.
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
- `createSurfaceAdapters(base)` — binds `desktop`, `web`, `cli`, `mail` and
  `sancho` surfaces to one backing queue so all of them read and decide the
  same records.
- `mailSendApprovalInput(...)` and `sanchoTwoStepApprovalInput(...)` map module
  requests into the canonical record shape (resource `contextRef` carries the
  Mail message id or Health brief ref; Health defaults to step-up required).

## CLI

```sh
dirgha approvals list [--status=pending] [--kind=spend] [--json]
dirgha approvals show <id> [--json]
dirgha approvals request --kind=spend --tool=pay --action=charge \
  --target=card --summary="Spend $20" [--json]
dirgha approvals approve <id> --reason="ok" --idempotency-key=k1 [--step-up=webauthn:<proof>] [--json]
dirgha approvals deny <id> --reason="no" [--json]       # alias: refuse
dirgha approvals cancel <id> --reason="withdrawn" [--json]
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
(`wait(approvalId, { timeoutMs, pollIntervalMs, signal })`) plus a polling
implementation over any `ApprovalReader`. It does not depend on the durable
runner wait/signal primitive; a durable adapter can implement the same
interface later.

## Remaining UN4 follow-ups

- Wire the desktop/web approval center UI to render canonical fields
  (`kind`, `riskLevel`, `resource.diffRef/contextRef`, `canonicalStatus`,
  `stepUp`, `auditRef`/`receiptRef`).
- Replace the default step-up proof check with deployment WebAuthn/TOTP
  verifiers behind the existing `StepUpVerifier` hook.
- Add a durable-runner-backed `ApprovalWaiter` once the durable wait/signal
  branch lands, and mobile surface adapter wiring.
