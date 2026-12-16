# ADR-0002: Per-surface approval state machines, fail-closed on unknown

**Status:** Accepted
**Date:** 2026-12-16

## Context

Three surfaces render one decision with different vocabularies, and one shared
enum would have to lie about at least two of: desktop session scope, CLI digest
binding, and the web countdown.

- **Desktop.** `ApprovalStatus` is `pending | approved_once | approved_session |
  denied | cancelled | expired`, with `requestedAt` and `resolvedAt` but no
  expiry timestamp, so a client cannot compute a countdown.
- **Control plane (web).** The DTO is `pending | approved | refused | expired |
  expired_unowned`, with `secondsRemaining`, a 45-second default window, and a
  `410` once it has passed.
- **CLI.** The S2 contract binds a ticket to the SHA-256 digest of the exact
  `{tool, input}` payload, needs `m` distinct registered approvers of `n`, caps
  lifetime at `ttlSeconds` (max 3600), and treats a closed window as refusal.

## Decision

1. Each surface owns an explicit state machine over its own states:
   `desktop/src/features/execution/approvalState.ts`,
   `packages/control-plane/src/types.ts`, `src/safety/approval-contract.ts`.
2. Unknown or missing states are fail-closed: an unrecognised status maps to an
   `unknown` presentation with an empty action list, and only an explicitly
   `pending` row exposes a decision.
3. No surface computes expiry it was not given: desktop renders the service's
   `expired` and never derives a deadline from `requestedAt`.
4. Vocabulary is not translated; `approved_once`/`approved_session` are not
   flattened into `approved` and `refused` is not rewritten as `denied`, so any
   mapping is one-directional and documented as lossy.
5. A decision names the action it approves; desktop and CLI carry an action
   digest, and an approval that cannot name its digest does not count.

## Consequences

- Desktop cannot show a countdown without a protocol field: a stated limitation.
- A backend sending a new status shows "no action is allowed" until the client
  knows it — the intended failure.
- Receipt vocabulary (`ALLOW|DENY|INDETERMINATE|ESCALATE`) stays separate from
  presentation status, so a rename cannot change an audit record.

## Alternatives considered

- One universal enum — loses session scope, digest binding and the countdown.
- Client-side expiry from `requestedAt + 45` — claims a deadline never agreed to.
- Treating unknown as pending — the exact fail-open this ADR forbids.
