# Notifications and mobile approval follow-up

**Status:** implemented in `packages/control-plane` (AV15 backend slice). The
control plane now records redacted notification events in the workspace event
journal and a durable outbox, exposes a minimal deep-linkable pending approval
queue, and accepts idempotent approval decisions from web, mobile and desktop
clients. No live push service is bundled: the default sender records the outbox
row as `skipped` and a mock sender is available for tests.

## Notification events and outbox

Every notification is written to three places:

1. the workspace `events` journal with type `notification.<kind>`;
2. the SSE bus (`GET /api/v1/events?workspaceId=...`), so connected web and
   desktop clients wake immediately;
3. `notification_outbox`, scoped by `workspace_id` and optional `user_id`
   (`NULL` means workspace-wide), with delivery state (`pending`, `sent`,
   `failed`, `skipped`).

| Kind | Emitted when | Target |
|---|---|---|
| `run.completed` | A durable automation run reaches `succeeded` or terminal `failed` (retryable requeues do not notify) | workspace-wide |
| `turn.completed` | A server-side chat turn completes | requesting user |
| `approval.requested` | Any approval opens (`POST /api/v1/approvals`, chat/ACP/relay/Captain/MCP gates) | assignee when routed to a person, otherwise workspace-wide |
| `approval.decided` | An approval is approved or refused | requester when known, otherwise workspace-wide |

### Delivery adapter

`packages/control-plane/src/notifications/service.ts` exports:

- `NotificationSender` — `deliver(message)` may return synchronously or a
  promise. Push and webhook integrations implement this interface.
- `OutboxNotificationSender` — default; records `skipped` with
  `no_adapter_configured`, never makes a network call.
- `MockNotificationSender` — records messages in memory and returns `sent` for
  tests and local dry runs.

Delivery is best-effort: an adapter failure is stored on the outbox row and is
never rethrown at the request that emitted the notification.

### Redaction

Redaction happens before persistence, not at render time
(`src/notifications/redact.ts`):

- secret-shaped keys (`secret`, `token`, `password`, `apiKey`, `authorization`,
  `cookie`, `credential`, `privateKey`, `csrf`, `leaseToken`, `session`) are
  replaced with `[redacted]`, recursively; public decision signatures stay
  intact for desktop verification;
- credential-shaped strings (`Bearer ...`, `drg_...`, `sk-...`, GitHub/Slack
  tokens, JWTs) are replaced with `[redacted]`;
- approval journal/SSE payloads are redacted too, and notification payloads are
  minimal: they never include tool `input`, `hostDigest` or the decision
  ticket/signature (only the public approval/SSE event keeps the signature).

## Mobile-friendly approval endpoints

All routes require a workspace credential (`dirgha_session` cookie or
`Bearer drg_...` API token) and workspace membership. Cross-workspace ids are
`404`/`403`; a non-member is denied.

### `GET /api/v1/approvals/pending?workspaceId=...`

Returns pending approvals with only the fields a follow-up card needs:

```json
{
  "approvals": [
    {
      "id": "apr_...",
      "workspaceId": "wsp_...",
      "tool": "shell",
      "action": "exec",
      "target": "build-host-01",
      "status": "pending",
      "requestedAt": "2026-12-19T20:00:00.000Z",
      "expiresAt": "2026-12-19T20:00:45.000Z",
      "secondsRemaining": 44,
      "assigneeUserId": null,
      "assigneeRole": null,
      "deepLink": "https://dirgha.ai/approvals/apr_...",
      "appLink": "dirgha://approvals/apr_..."
    }
  ],
  "count": 1,
  "serverTime": "2026-12-19T20:00:01.000Z"
}
```

The web link uses `DIRGHA_WEB_BASE_URL`; `appLink` is the mobile deep-link
scheme. `input`, `hostDigest`, signatures and tickets are never present.

### `POST /api/v1/approvals/:id/decide`

Body: `{ "decision": "approve" | "refuse", "note"?: string }`.

- Cookie sessions must send the `x-dirgha-csrf` header matching the session and
  the readable `dirgha_csrf` cookie. Any explicit `Origin` header must match the
  request origin or a configured first-party origin; `Origin: null` and foreign
  origins are refused with `403`. Bearer-token callers are exempt from CSRF
  (no ambient credential).
- Missing credentials are `401`; a viewer, routed-away approver or non-member is
  `403`; an expired window is `410`; a conflicting decision is `409`.
- **Idempotency:** send `Idempotency-Key: <key>` (or body `idempotencyKey`,
  ≤200 chars). The key is hashed and scoped to the workspace. Replaying the
  same key for the same approval and decision returns the exact prior response
  with header `idempotency-replayed: true`, without emitting new events,
  re-sending notifications, or re-applying an Avatar/relay action. Reusing the
  key for a different approval or decision is `409`.
- **Double decide:** repeating the same decision by the same caller (without a
  key) also returns the stored prior result with `idempotency-replayed: true`;
  the opposite decision remains `409`.

A successful decision publishes `approval.decided` plus the
`notification.approval.decided` outbox event, so mobile/web listeners wake and
the requester's follow-up view updates.

### `GET /api/v1/follow-up?workspaceId=...&limit=50`

Returns the caller's follow-up state for one workspace:

```json
{
  "workspaceId": "wsp_...",
  "userId": "usr_...",
  "role": "approver",
  "serverTime": "...",
  "pendingApprovals": [],
  "notifications": [],
  "counts": { "pendingApprovals": 0, "notifications": 0 }
}
```

`pendingApprovals` uses the same minimal deep-linkable view and is filtered to
decisions the caller may act on (viewers receive an empty list).
`notifications` contains recent outbox rows addressed to the caller or the whole
workspace, newest first, with redacted payloads and delivery status.

## Desktop and mobile parity

- The desktop control-plane approvals panel already uses
  `GET /api/v1/approvals` and `POST /api/v1/approvals/:id/decide` with session
  CSRF, so it receives the same idempotent replay semantics without a separate
  contract. Its SSE subscription receives the new `notification.*` events.
- The mobile shell loads the hosted PWA; deep links can target the
  `dirgha://approvals/<id>` app link or the absolute web URL (`deepLink`).
  Native push delivery is intentionally not wired to a live provider in this
  slice.

## Verification

```bash
node --test packages/control-plane/test/notifications-mobile.test.ts
node --test packages/control-plane/test/approvals.test.ts \
  packages/control-plane/test/approval-routing.test.ts \
  packages/control-plane/test/avatar-captain-apply.test.ts \
  packages/control-plane/test/durable-runs.test.ts \
  packages/control-plane/test/route-coverage.test.ts
npx tsc --noEmit -p packages/control-plane/tsconfig.json
npx tsc --noEmit -p tsconfig.json
```

## Remaining follow-up work

- Wire a real push/webhook `NotificationSender` implementation and per-user
  notification preferences; the outbox and adapter boundary are in place.
- Add read/unread acknowledgement and retention controls for outbox rows.
- Add the mobile PWA approval card/notification center UI and desktop
  notification center; the API contract and deep links are ready.
