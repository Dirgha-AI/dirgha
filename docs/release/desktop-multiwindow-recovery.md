# Desktop multi-window, multi-root and recovery (D13)

Status: the host-boundary logic is implemented and tested against a fake app
and window manager. The native adapter that plugs it into Tauri is not wired in
this change (see Limits).

## What is in place

All of it lives in `desktop/src/app/window/`, with no runtime dependency added:

- **Single instance** (`singleInstance.ts`). `parseLaunchRequest` turns argv
  into one request: a deep link (`dirgha://open?path=...`, repeated `path`,
  `folder` and `file` parameters, or a pathname) plus any CLI paths.
  `startSingleInstance` claims the instance lock; the first process opens one
  main window and subscribes to later launches, while a second launch never
  opens a window: it forwards its request over IPC and the running instance
  focuses its window and delivers the request. If forwarding is not possible
  yet (the owner is still starting), the second launch at least raises the
  existing window.
- **Window state** (`windowState.ts`). Bounds, maximized and the last display
  are persisted as JSON. On restore they are validated against the displays
  that exist now: unreachable bounds are recentered on the last known display
  (or the primary), partly hidden bounds are moved fully onto the display they
  are most on, oversized windows are clamped to the work area, width never goes
  below `MIN_WINDOW_WIDTH` (360), and a maximized window stays maximized.
  Missing, malformed or wrongly typed state falls back to a centered default
  instead of failing the launch.
- **Multi-root** (`multiRoot.ts`). A window can open several workspace roots.
  Roots are identified by their normalized path (a trailing separator is the
  same root), each keeps its own settings overrides, the file tree is grouped
  in root order with sorted entries, and removing a root keeps the others and
  activates a neighbor. Per-root settings are resolved as user settings plus
  that root's overrides only.
- **Recovery** (`recovery.ts`). `SessionRecovery` captures windows (label +
  state), workspace roots and the active root, and writes a versioned snapshot
  on `flush()` (the host calls it on a debounce or before quit).
  `restore()` in a new process returns the written snapshot, or defaults with
  `source: "missing" | "corrupt"` when the entry is absent or broken. A kill
  between flushes loses only what was not flushed; a corrupt entry never
  throws.
- **Native minimum** (`desktop/src-tauri/tauri.conf.json`). The main window's
  `minWidth` is now 360, matching the clamp. The web shell is laid out from
  320 (`MIN_SHELL_WIDTH` in `desktop/src/app/layout.ts`), so an embedded or
  resized web view is usable below the native minimum.

## Verification

Run from `desktop/`:

```bash
npx vitest run src/app/window src/app/shellWidths.test.tsx src/app/useNavigationDrawer.test.ts
npx tsc --noEmit -p tsconfig.json
```

The suites cover: one window on the first launch and focus + forward (never a
duplicate window) on the second, deep-link and CLI forwarding, fallback focus
when forwarding is unavailable, default/restore/clamp/off-screen/multi-display
window state, corrupt-state fallback, root add/dedupe/remove/group/settings,
snapshot flush/kill/restore and corrupt-snapshot fallback, and the shell at
three widths (320, 360, 1024) where the sidebar is a drawer below the
breakpoint and a column above it. `desktopConfig.test.ts` keeps
`tauri.conf.json` and the TypeScript constants in sync.

## Limits

- The Tauri adapter (`SingleInstanceHost` backed by the single-instance
  plugin, `StateStore` backed by the window-state/store plugins) is the next
  integration step; adding those plugins would add runtime dependencies, which
  this change deliberately avoids. The interfaces are the seam.
- OS-level behavior (a real second launch raising a real window, a real crash
  restoring a real process) is covered here only through the fake host; the
  Playwright native harness was not run on this host.
- `minHeight` remains 680; a display shorter than that still lets the window
  be moved and resized, but the minimum-height policy for small screens is not
  part of this change.
