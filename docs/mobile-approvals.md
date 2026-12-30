# Mobile approval round-trip

<!-- evidence: mobile/src/approvals/decide.test.ts mobile/src/approvals/sheet.test.ts mobile/src/approvals/outbox.test.ts -->

The M7 slice of Dirgha Mobile: a push or notification action opens an
approval sheet, the person decides, and the agent continues once the SSE ack
arrives. The code lives in `mobile/src/approvals/` and is deliberately
platform-free: every capability the phone provides is an injectable
interface, so the same logic runs in the Capacitor shell, the PWA and the
test suite.

## Flow

1. **Deep link → sheet.** `ApprovalDeepLinkRouter` accepts only
   `dirgha://approvals/<id>`, `dirgha://app/approvals/<id>` and
   `https://dirgha.ai/app/approvals/<id>` (plus `app.dirgha.ai`). Unknown
   schemes, untrusted hosts, non-approval paths, malformed ids and links
   carrying credential-shaped parameters (`token`, `code`, `session`, …) are
   rejected before anything navigates. The link carries an id and an optional
   action hint, never a secret.
2. **Sheet.** `ApprovalSheetPresenter` renders `renderApprovalSheet(...)`:
   `role="dialog"`, `aria-modal`, labelled title and summary, a polite live
   region, a described hint, and both actions kept in the DOM with
   `aria-disabled` so screen readers can reach the reason. Both approve and
   deny need a second tap inside a short confirm window.
3. **Biometric step-up.** Approve goes through `BiometricStepUp` first. The
   gate is injected; when hardware, enrolment or permission is missing the
   sheet says so and approve stays disabled. Deny does not require step-up.
   A cancelled or failed prompt sends nothing.
4. **Idempotent decide.** One decision intent owns one idempotency key. The
   key is reused across double taps (dropped while in flight), 401 re-auth,
   ack timeouts, retries and offline replay.
5. **SSE ack.** States move `submitting` → `awaiting_ack` → `acked`. The ack
   comes from the workspace SSE stream (`approval.decided` /
   `approval.expired`); `ApprovalAckTracker` parses frames incrementally,
   de-duplicates replayed event ids, and remembers an ack that arrived before
   the HTTP response was processed.
6. **Rollback.** A retryable failure or an ack timeout with a still-pending
   approval rolls the sheet back to pending with a retry message. A timeout
   where the server already decided resolves to the server state instead.

## Server answers

| Answer | Behaviour |
|---|---|
| 200/201 | Wait for the SSE ack; refresh after a timeout. |
| 401 | Re-authenticate once via `SessionBoundary`, retry with the same key. |
| 409 | Refresh the approval and show its real status; never pretend the decision applied. |
| 410 / past `expiresAt` | Mark expired, disable both actions. |
| `cancelled` record (GET or 409) | Terminal: show the withdrawal, disable both actions, send nothing. |
| Offline / transport error | Queue the decision in the outbox with its key. |
| Retryable 5xx | Roll back to pending, keep the key for retry. |

## Offline queue

`ApprovalOutbox` stores `{approvalId, decision, idempotencyKey, createdAt,
expiresAt, attempts, nextAttemptAt}` in an `OutboxStore` (IndexedDB in the app,
`MemoryOutboxStore` in tests). `drain` replays FIFO, drops items past their TTL,
stops on 401 (needs sign-in), backs off on retryable failures, and reports
`sent / conflicts / expired / cancelled / failed / retried / skipped /
remaining`. A
replayed decision is intent, not execution: the server still re-checks policy
and the approval hash.

## Accessibility and layout

- Modal dialog semantics, labelled heading, described summary, polite live
  region for every state change, `aria-busy` while sending.
- Actions stay focusable when unavailable (`aria-disabled`) and reference the
  hint that explains why.
- Fluid layout down to 320px: `width: 100%`, wrapping actions, `min-height:
  3rem` (48px / 48dp) targets, stacked full-width buttons under 360px.
  Evidence:
  `mobile/evidence/approval-sheet-320.png`.

## Verify

```bash
cd mobile
npm test          # node --test src/approvals/*.test.ts
npm run typecheck # tsc -p tsconfig.json --noEmit
```

Regenerate the screenshot:

```bash
node mobile/scripts/render-approval-sheet.mjs > /tmp/approval-sheet.html
# then screenshot /tmp/approval-sheet.html at 320x640 (see the script header)
```

## Not in this slice

- Native push/notification action wiring and the Capacitor biometric plugin
  are shell adapters (injected here, not imported).
- The SSE transport itself (reconnect, Last-Event-ID) belongs to the network
  resilience slice; this slice consumes parsed events.
- The IndexedDB-backed `OutboxStore` implementation ships with the app shell;
  this slice defines the interface and the in-memory store.
