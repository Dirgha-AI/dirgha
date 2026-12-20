# Push Notifications — Privacy Review

**Scope**: mobile push foundation (M6) in `mobile/src/push/` and the
control-plane device registry in `packages/control-plane/src/push/`.
**Status**: reviewed for the foundation slice; the sender to FCM/APNs is not
part of this change (see *Residual risks and gaps*).

## Summary

Push is treated as a **hint, not an authority**. The payload carries opaque
identifiers and fixed generic copy; it never carries prompts, diffs, tool
arguments, file paths, transcripts, or health data. Acting on a notification
always requires an authenticated session and a server-side policy re-check,
so a forged or replayed notification can route the user to a screen but cannot
perform an action.

## Data inventory

### What leaves the device through the push provider

Built by the payload builders (`mobile/src/push/redaction.ts`,
`packages/control-plane/src/push/payload.ts`):

| Field | Content |
|---|---|
| `version` | Always `1` |
| `kind` / `channelId` | `approval`/`approvals`, `run`/`runs`, `alert`/`alerts` |
| `title`, `body` | Fixed generic copy per kind (for example "Approval needed" / "A workspace action is waiting for your decision.") |
| `deepLink` | Allowlisted in-app route with an opaque id (`/approvals/<id>`, `/runs/<id>`, `/alerts[/<id>]`) |
| `approvalId` / `runId` / `alertId` / `workspaceId` | Opaque identifiers, validated against `^[A-Za-z0-9_-]{1,64}$` |
| `expiresAt` | Optional ISO-8601 UTC timestamp |

The builders have no free-form title/body/content parameter, so sensitive
text has no field to travel in. Extra properties passed by a caller are
ignored, not copied. Incoming payloads are re-parsed through an allowlist and
a deep link is only accepted when it matches the route derived from the
validated kind and ids; unknown fields are dropped and tampered links are
rejected.

### What the server stores

The registry record (`PushDeviceRecord`) holds: device id, platform, app
version, the push registration token, workspace/user binding, and
created/updated/last-seen/revoked timestamps. The registration token is a
credential-like value:

- it is stored server-side only and never returned by the HTTP API
  (`toPublicPushDevice` omits it and the owning user id);
- it is never written to logs; the client log sanitizer redacts token-like
  values and sensitive keys recursively.

### What is never collected

No location, contacts, advertising id, or notification-open analytics. The
mobile log entries carry event names plus device id, platform and status only.

## User-facing privacy controls

- **Permission first.** On Android 13+ and iOS the OS prompt is the gate. The
  controller checks permission, requests it only when it is still
  undetermined, and creates channels only after that.
- **Denied or unavailable means inbox, not pressure.** When permission is
  denied (or the plugin is absent from the build), the app does not request a
  token and does not call `register()`. It shows an in-app inbox entry saying
  approvals and run updates will appear there instead. The same fallback is
  used when the push plugin is not installed, so a build never pretends push
  works.
- **Lock-screen minimization.** The approvals channel uses Android
  importance 5 with `secret` visibility (no content preview on the lock
  screen); runs and alerts use `private` visibility. Approvals are the most
  sensitive class and are the least visible.
- **Deregistration.** Turning notifications off unsubscribes listeners and
  revokes the device registration on the server. Token rotation replaces the
  stored token; the public device list shows only active registrations.

## Threat model

| Threat | Mitigation |
|---|---|
| Forged/tampered payload with a hostile deep link | Allowlist parse; link must equal the route derived from kind + validated ids; unknown fields dropped |
| Sensitive content on the lock screen | Generic copy only; approvals channel `secret`, runs/alerts `private` |
| Token leakage through logs or API responses | Sanitizer on every log call; public projection omits the token |
| Replay of an old approval notification | Push only routes; the approval sheet re-authenticates, re-checks the request hash and policy, and the approval TTL is enforced server-side |
| Device stolen while unlocked | Out of scope for push itself; approval actions remain gated by session/biometric step-up in the approval flow |
| Malicious registry client registering another user's device | Every route requires an authenticated identity, workspace role, and CSRF double-submit for cookie mutations; records are keyed by workspace + user + device |

## Retention and lifecycle

- Registration is keyed by `workspaceId + userId + deviceId`; re-registering
  the same device updates the token in place, and a revoked device is
  reactivated only by an explicit new registration.
- Deregistration revokes rather than deletes, keeping an audit trail of the
  revocation timestamp while removing the device from active lists.
- The default store is in-memory and process-local. It is explicitly not
  durable across restarts; a deployment must inject a durable store for
  production.

## Residual risks and gaps

1. **Push provider visibility.** FCM/APNs see payload metadata and the
   device token. The payload is already minimized, but provider-side
   retention is outside Dirgha's control.
2. **No sender yet.** This slice stores tokens and builds payloads; it does
   not send pushes. A sender must be added before delivery can be claimed,
   and it must reuse the payload builder rather than accepting free-form
   content.
3. **Durable registry.** The in-memory default loses registrations on
   restart; production needs the durable implementation behind the
   `PushTokenStore` interface.
4. **Logout/revoke sweep.** Sign-out flows must call deregistration; that
   wiring lives in the auth/session work, not this slice.
5. **Device-level presence suppression** (skip push while the user is active
   elsewhere) is not implemented; it is an approval-round-trip concern.
6. **Notification action buttons.** Actionable approval buttons are out of
   scope here; when added they must open an authenticated, biometric-gated
   sheet and must never execute a destructive decision from the lock screen.
