# Desktop multi-window lifecycle (DESK-27)

Status: the lifecycle manager, both platform adapters and the Settings card
are implemented and tested against a fake host. The native adapter compiles
against the Tauri v2 API but was not exercised on a real native window in
this change (see Limits).

## What is in place

The decision half lives in `desktop/src/app/window/`, the settings surface in
`desktop/src/features/windows/`, with no new runtime dependency:

- **Targets** (`targets.ts`). A window shows one Session, one file or the
  home surface. Paths are normalized once (trailing separators,
  backslashes, drive-letter case) so the same file is one target.
- **Lifecycle** (`lifecycle.ts`). `WindowLifecycle.open(target)` focuses the
  window already showing that target and returns `focused`; otherwise it
  opens a new window and returns `opened`. A single-window host returns
  `degraded` (the one window switches target) instead of pretending a window
  was created. `focus` raises a window, `updateWindowState` records a host
  move/resize, and `markUnsaved` tracks editor/agent state. At most 12
  windows are allowed; the 13th new target is refused with a reason.
- **Close with unsaved confirmation** (`requestClose`). A marked-dirty window
  asks the platform first. A declined answer, a throwing dialog or a missing
  dialog keeps the window open (`cancelled`). A host that refuses to close
  reports `unsupported` and the manager keeps its state unchanged.
- **Last window** (`requestClose` + `setBehavior`). When the last window
  closes, behavior `quit` asks the platform to exit and reports whether that
  succeeded; `keep` leaves Dirgha running so agents and pending approvals
  survive. The default is `keep`.
- **Layout persistence** (`layoutSnapshot.ts`, `layoutRestore.ts`). After
  every change the manager writes one versioned snapshot: every window's
  target, bounds/maximized/display, the active window, the last-window
  setting and a timestamp. Restore validates the snapshot against the
  displays that exist now (reusing `windowState.ts`), reopens each saved
  window, and falls back to one fresh home window when the snapshot is
  missing, corrupt, a foreign version, or no saved window could be reopened.
  A single-window host adopts its one window and reports `single-window`.
- **Platform seam** (`platform.ts`, `tauriPlatform.ts`). `WindowPlatform`
  covers capabilities, displays, open/focus/close, discard confirmation and
  quit. The web adapter reports one window and degrades; the Tauri adapter
  lazily imports the window/monitor/process APIs, so a browser import loads
  nothing native. The factory chooses by the shell's IPC globals, the same
  test `main.tsx` uses. `currentWindowLabel()` is an optional seam; the web
  adapter returns `main` and the Tauri adapter reads the current webview
  label.
- **Window target hydration** (`targetHydration.ts`,
  `features/windows/useWindowTargetHydration.ts`). On launch a window reads
  only its label's persisted target from the layout snapshot (strict parse,
  home fallback when missing/corrupt/unknown) and hydrates the shell: a
  Session becomes active or a file opens in the inspector workbench after a
  readability check. Switching Session or file inside the window writes the
  label's target back without rewriting other windows' geometry. The file
  tree offers a per-file "Open in new window" action over
  `useOpenInNewWindow` / `WindowLifecycle.open({ kind: "file", path })` with
  focus dedupe and the web single-window disabled reason.
- **Settings surface** (`features/windows/WindowsCard.tsx`). Settings >
  General shows the open windows (label, target kind, active/unsaved), Focus
  and Close actions, "Open a new window", and the last-window setting with a
  polite status line for every outcome. On the web build the note explains
  the single browser window and the window actions are disabled with a
  stated reason rather than silently doing nothing. The card is laid out for
  320, 768 and 1440 with one DOM (`data-layout`).

## Verification

Run from `desktop/`:

```bash
npx vitest run src/app/window src/features/windows
npx tsc --noEmit -p tsconfig.json
```

The suites cover: open + focus dedupe (Session, file, trailing separator),
empty-target refusal, the 12-window ceiling, host open failure, unsaved close
declined/confirmed, host close refusal, quit/keep on the last window, a
refused quit reported honestly, reopening after the last close, view caching
and subscription, geometry persistence, save/restore of windows + targets +
active + behavior, off-screen recentring, corrupt/foreign snapshots,
single-window degradation, strict snapshot parsing, web-adapter confirmation
failing closed, platform selection, target normalization, and the Settings
card at 320/768/1440 plus open/focus/close/last-window flows.

## Limits

- The Tauri adapter is wired but not exercised on this host: `openWindow`
  treats construction as the point of no return, and `quit` uses the process
  plugin's `exit(0)`. A real second window, a real mixed-DPI move and a real
  native quit remain to be smoke-tested in the native harness.
- The Settings card opens a home window; the sidebar Session menu, command
  palette and file tree call the same manager for per-Session/file windows
  (with focus dedupe, the 12-window ceiling and web disabled reasons). A
  launched window hydrates its label's persisted Session/file target and
  persists switches back; file targets reuse the window's existing Session
  context, so a file target with no selected Session falls back to home.
- Monitor work areas come from monitor position/size divided by the monitor
  scale factor; a mixed-DPI virtual desktop may need host correction.
- `recovery.ts` (crash snapshot of windows + roots) and this layout snapshot
  are separate keys. A later change can merge them once crash recovery also
  carries per-window targets.
