# AGENTS.md — notification inbox

The standalone notification inbox: the list of notifications the shell
recorded, with filters, search, read/unread, dismiss/clear and deep links back
to the related session or file.

## Modules

| Path | What lives there |
|---|---|
| `inboxTypes.ts` | Breakpoints/layout, filter vocabulary, deep-link shape, `NotificationInboxClient` contract and result types |
| `inboxModel.ts` | Pure filtering/search, unread counts, deep-link extraction and display helpers |
| `inboxStore.ts` | Durable storage over the existing `NotificationEntry` / reducer contract: validation on read, bounded cap dropping oldest read first, local adapter |
| `inboxClient.ts` | Runtime adapter over the existing shell notifications controller, plus fail-closed default |
| `NotificationInboxPage.tsx` | Page states, header/badge, filters, search, keyboard flow and clear-all confirmation |
| `NotificationRow.tsx` | One notification row: title, body preview, kind, timestamp, read/unread, dismiss, link |
| `NotificationInboxPage.module.css` | Token-only styles keyed off `data-layout` |

## Invariants

1. **The client is injectable.** The page takes a `NotificationInboxClient`;
   the app passes `createRuntimeNotificationInboxClient(controller)`, tests
   pass a fake. No component touches storage or transports directly.
2. **Never fabricate notifications.** Loading, offline, error, empty and
   empty-after-filter states are distinct and plainly stated. A failed load
   shows no list.
3. **Validate on read.** Stored records are checked field by field; corrupt
   entries are dropped and counted (`dropped`), never rendered and never
   thrown. A completely unreadable payload drops as one corrupt record.
4. **Bounded persistence.** The stored list never exceeds
   `MAX_CENTER_ENTRIES`; overflow drops the oldest read entries first, then
   the oldest unread entries. Storage failures surface as `offline`, never as
   a silent success.
5. **Deep links fail closed.** A target opens a session when it names a live
   session and a file when it names one; blank ids are ignored. The app
   resolves a session against loaded threads through the existing deep-link
   helpers and opens files through `openPath`.
6. **Keyboard and widths.** Rows use roving focus: arrow keys/Home/End move,
   Enter opens, Delete dismisses. The page is checked at 320, 768 and 1440 px
   through `inboxLayoutAt` and the CSS `data-layout` grid.
7. **Keep modules under 400 lines.** Append tests next to the module they
   cover, run `npx vitest run src/features/notifications`, then
   `npx tsc --noEmit -p tsconfig.json`.
