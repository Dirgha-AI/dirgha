# Desktop notifications, tray and background sessions

<!-- evidence: desktop/src/features/notifications/approvalNotifications.test.ts -->

The desktop shell raises local notifications for approval requests, finished
runs and errors, keeps an in-app notification center as the honest fallback,
and lets the native tray coordinate background work. Everything here is
machine-local: notification text never leaves the machine and is never sent to
the App Server or another workspace.

## Two outlets, decided independently

Every signal has two possible outlets:

1. **In-app center** (`desktop/src/features/notifications/notificationCenter.ts`)
   — a bounded, newest-first list with unread counts per category, mark-read,
   dismiss and clear. It always records the signal first.
2. **OS notification** through the `OsNotifier` port
   (`desktop/src/features/notifications/types.ts`) — attempted only when the
   category is enabled and quiet hours allow it.

A notification is a courtesy, never a gate: an approval still blocks the gated
action until it is decided, whether or not a signal was seen.

### Adapters behind `OsNotifier`

| Host | Adapter | Behaviour |
| --- | --- | --- |
| Web / Tauri webview | `createBrowserNotifier` | Standard `Notification` API. Never prompts implicitly from a background event; `default` permission is reported as undelivered. |
| Native desktop shell | `createDesktopNotifier` | Uses the bridge the shell injects at `window.__DIRGHA_DESKTOP__.notifications` (permission, show, activation). Absent bridge = `unsupported`. |
| Tests / previews | `createMemoryNotifier` | Records requests and lets a test activate one. |

`resolveOsNotifier()` picks the injected desktop bridge when present and the
browser adapter otherwise.

## Approval flow

1. The App Server emits an approval event; the workspace reducer stores it in
   `state.approvals`.
2. `useApprovalNotifications` sees a pending approval it has not announced,
   records one center entry (id `approval:<approvalId>`, so a repeat replaces)
   and calls `deliverApprovalNotification`.
3. The OS attempt carries the exact target: thread, turn, item and approval.
4. A click on the OS notification returns that target. `resolveDeepLink`
   checks it against the loaded threads and `applyDeepLink` navigates to
   Threads (unless already there), selects the thread, focuses the item and
   opens the approval in the review pane.
5. A target whose thread no longer exists resolves to `thread-missing` and
   does nothing rather than guessing a nearby thread.

## Run finished / run failed events

The workspace controller publishes live runtime events through
`controller.subscribeEvents`. `useInboxRunSignals` wires a small subscriber
(`inbox/inboxSignalsSubscriber.ts`) that maps each terminal `turn.completed`
outcome with the pure mapper (`inbox/inboxSignals.ts`) and records it through
the same notifications controller/store as approvals:

- completed turn → category `runFinished`, id `run:<turnId>`, title
  "Run finished";
- failed turn → category `error`, id `run:<turnId>`, title "Run failed" and
  the sanitized machine error code only (an unsafe or overlong code fails
  closed to `UNKNOWN_ERROR`; raw `errorMessage`, prompts, message bodies and
  thread titles are never copied into the entry).

Targets carry the session (`threadId`) and turn (`turnId`), plus a
repo-relative `filePath` when a matching artifact with a safe relative
`storagePath` is known. Repeat deliveries with the same outcome id are
deduped in a bounded FIFO set (200 ids) and the stored list stays capped at
`MAX_CENTER_ENTRIES` (50) through the existing inbox reducer/store. A disabled
category preference (`taskComplete` / `errors`) suppresses entry creation at
the time the event arrives; quiet hours still only gate OS delivery. Opening a
new entry marks it read through the same `open` / inbox mark-read path as
approvals.

## Standalone notification inbox

The Notifications destination (`desktop/src/features/notifications/inbox/`)
renders the same `NotificationEntry` records as a full-page inbox: filters
(all, unread, approvals, run finished, errors), search over title/body,
mark read/unread, dismiss one, clear-all behind a confirmation, and a deep
link to the related session or file when `target` carries one. The view takes
an injectable `NotificationInboxClient`; the app passes
`createRuntimeNotificationInboxClient(controller)` over the shell controller,
and tests pass a fake.

The shell persists the bounded list under `dirgha.notificationInbox.v1`:
records are validated field by field on read (corrupt entries are dropped and
counted, never thrown), and overflow drops the oldest read entries first,
then the oldest unread entries. Storage failures surface as `offline` rather
than a fabricated empty list. Keyboard flow: arrows/Home/End move between
rows, Enter opens, Delete dismisses.

## Permission states

The center states all of these plainly; none of them crash or hide the list.

| State | Meaning | What the user sees |
| --- | --- | --- |
| `granted` | OS alerts allowed | OS notification attempted |
| `denied` | OS alerts blocked by the user/host | "Desktop alerts are blocked. Notifications stay in this list." |
| `default` | Not asked yet | "Desktop alerts are off until you allow them." with an Enable action (asks on that gesture); entries stay in the list |
| `unsupported` | Host has no notification API/bridge | "This host has no desktop alerts. Notifications stay in this list." |

Delivery outcomes (`shown`, `denied`, `unsupported`, `failed`, `suppressed`)
are normalized by the adapter; a throwing bridge becomes `failed`.

## Preferences and quiet hours

`desktop/src/features/notifications/prefs.ts` persists `{ approvals,
taskComplete, errors, sound, quietHours }` under
`dirgha.notificationPrefs.v1` (machine-local, corrupt values fall back to
defaults). Categories map to the settings switches: approvals → Approval
requests, run finished → Run finished, errors → Errors.

Quiet hours:
- Local `HH:MM` start/end; an overnight window (start later than end) wraps
  midnight; start equal to end is no window; invalid times never silence.
- Quiet hours suppress **OS delivery only**; the in-app center still records
  the entry.
- A disabled category is reported as `category-disabled`, which takes
  precedence over quiet hours as the reason.

## Tray and background sessions

`desktop/src/features/notifications/tray.ts` owns the menu model and the
dispatch:

- Menu: **Show Dirgha** (enabled while the window is hidden), **New Session**
  (enabled when a project can create one), **Quit Dirgha** (always).
- The badge is the unread count; the tooltip names running sessions and unread
  items.
- Hiding the window never stops a Session: runs belong to the App Server, not
  the webview. `shouldKeepRunning` is true for running/queued/waiting-approval
  sessions while hidden, and false once quitting.

The native tray is a host capability. The desktop shell injects a `TrayHost`
at `window.__DIRGHA_DESKTOP__.tray`; the web build resolves to a no-op host,
and tests use `createFakeTrayHost()`. The shell, not this bundle, creates the
tray icon and window.

## Verification

From `desktop/`:

```bash
npx vitest run src/features/notifications src/features/settings/sections/NotificationsSection.test.tsx
npx tsc --noEmit -p tsconfig.json
```
