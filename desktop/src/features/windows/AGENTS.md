# desktop/src/features/windows — window settings surface

Purpose: the Settings > General card that lists open windows, raises or
closes one, opens a new one and chooses what happens when the last window
closes.

| Module | Responsibility |
|---|---|
| `WindowsCard.tsx` | The card DOM at 320 / 768 / 1440 (`data-layout`) |
| `WindowsCard.module.css` | Layout-only responsive rules, tokens for colour |
| `useWindowLifecycle.ts` | Shared manager singleton + `useSyncExternalStore` |
| `useOpenInNewWindow.ts` | Sidebar/palette action: target -> manager.open + notice |
| `useWindowTargetHydration.ts` | Launch target hydration + switch persistence |

Invariants:
- The manager is the one from `src/app/window/lifecycle.ts`; this surface
  never creates windows itself.
- Tests inject a manager over a fake platform (`WindowsCard` `manager` prop).
- Buttons that cannot work on the web build are disabled with a stated
  reason; the card never silently no-ops.
- Every outcome the manager reports (opened/focused/degraded/failed/closed/
  cancelled/unsupported) is shown in the polite status line.
- Keep the DOM identical at every width; only CSS changes via `data-layout`.
- Open-in-new-window entry points call `lifecycle.open`, never create
  windows directly; on the web build the action is disabled with the stated
  single-window reason and refusals (including the 12-window ceiling) appear
  as a non-blocking status notice.

Test command (from `desktop/`):
`npx vitest run src/features/windows/WindowsCard.test.tsx src/features/windows/openInNewWindow.test.tsx src/features/windows/multiWindowLifecycle.test.tsx`
