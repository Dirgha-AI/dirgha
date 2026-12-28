# Platform-conventions (HIG) checklist

<!-- evidence: desktop/src/styles/shell-states.test.ts desktop/src/styles/tokens.test.ts mobile/src/approvals/sheet-states.test.ts -->

The desktop shell runs on Windows, macOS and Linux through Tauri v2. This file
inventories the platform conventions a desktop app is usually held to, records
what this repository actually proves for each one, and states plainly what has
not been checked. It is an evidence map and a checklist, not a HIG verdict.

**Method (2026-12-21).** Static review of the desktop shell in this worktree:
Tauri configuration, Rust host code, TypeScript window/tray/notification/dialog
code, styles and existing evidence documents. No macOS or Windows machine was
available, and no HIG review was performed. A row can be
`verified-with-file` for the code and still leave the platform experience
unverified; the last column says which.

**Refresh (2026-12-21).** The palette, sidebar, LSP and mobile rows were
re-checked against commits `fbde433f`, `a18c50d1`, `d5d547b7`, `cc5e59ba` and
`46ae4cd0`, the S17/S18 rows against `ff545018` (remaining bound
`aria-keyshortcuts` triggers), `27fbbcef` (palette sync-throw handling),
`19029d39` (review split/unified focus retention) and `bc0fe1b1` (module
display naming + settings placeholder copy), and the S20/S21 rows against
`8fc2687e` (keyboard shortcuts cheat sheet, Settings Git & PRs wired),
`d44811c5` (conversation splitter value semantics) and `ecf55c6a` (TabStrip
tablist structure) - all ancestors of this worktree's HEAD (`8fc2687e`) - and
against `docs/validation/desktop-gap-matrix.json`.
Every cited path exists in this worktree, but no test was executed while
refreshing - execution is restricted to the Linux host - so test citations are
file-and-test-name claims, not run results.

**Status legend** (the same legend as `docs/experience/INDUSTRY-STANDARDS.md`):

- **verified-with-file** - a file, config key or test in this worktree proves
  the statement. It does not mean the behaviour was observed on that OS.
- **claimed-unverified** - asserted in a doc or implied by code, with no
  committed OS-level artifact.
- **missing (gap)** - no file, test or gate found.

## 1. Shared conventions (all three platforms)

| Convention | Repo evidence | Status | What is not proven |
|---|---|---|---|
| Visible focus indicator | `desktop/src/styles/tokens.css:136-139` (`:focus-visible`, 2px signal ring); `desktop/src/styles/shell-states.test.ts`; `desktop/src/styles/tokens.test.ts` | verified-with-file | No real-browser focus-order audit; jsdom does not exercise focus order (`docs/experience/INDUSTRY-STANDARDS.md:10`, `docs/experience/KEYBOARD-AND-A11Y.md:315`) |
| Reduced motion | `desktop/src/styles/tokens.css:162-171`; `desktop/src/styles/startup.css:111`; `desktop/evidence/responsive-matrix/INDEX.md` captures with `reducedMotion: reduce` | verified-with-file | No test that the Tauri webview reflects each OS's reduce-motion setting |
| 24px pointer target | `desktop/src/styles/tokens.css:116-125` (`--target-size-min`, icon-only buttons) | verified-with-file (CSS) | No test or browser measurement; the token is not in `design/tokens.json` (`docs/experience/INDUSTRY-STANDARDS.md:12`) |
| Contrast themes | `desktop/src/styles/generated-tokens.css:345` (`data-theme="contrast"`); `scripts/design-conformance.mjs`; `docs/DESIGN.md` | verified-with-file | Palette contrast only; no rendered-screen contrast audit |
| Platform chord labels | `desktop/src/platform/modKey.ts:10-23` (`⌘` on macOS, `Ctrl+` elsewhere); `docs/experience/KEYBOARD-AND-A11Y.md:33-36` | verified-with-file | Labels depend on `navigator.platform` inside the webview; not checked on a real macOS, Windows or Linux webview |
| Reserved OS chords | `desktop/src/app/settings/chords.ts:231-266`; `desktop/src/app/settings/keybindings.ts:214-219` | verified-with-file (policy) | The list is product policy, not proof the OS reserves each chord |
| Settings shortcut | `Mod+,` in `desktop/src/app/settings/keybindings.ts`; `docs/experience/KEYBOARD-AND-A11Y.md:50` | verified-with-file | The macOS convention is met in-app, but there is no native Preferences menu item |
| Keyboard shortcuts cheat sheet | `Mod+/` in `desktop/src/app/settings/keybindings.ts:59-66`; `desktop/src/features/navigation/KeyboardShortcutsDialog.tsx` (read-only list rendered from `resolvedKeybindings()`, so remaps show immediately); opened at `desktop/src/App.tsx:603-604` and rendered at `:1261-1262`; `KeyboardShortcutsDialog.test.tsx` (7 tests) | verified-with-file (jsdom) | jsdom only; no packaged screenshot and no screen-reader check of the dialog |
| Command palette | `desktop/src/app/useCommandKeybindings.ts`; `desktop/src/features/navigation/CommandPalette.tsx:91-109,154-166,187-228,335` (rows expose `aria-keyshortcuts` from the effective binding; opening leaves selection to cmdk so the first available option is active; blank queries skip providers and providers run inside a microtask so a synchronous throw takes the async rejection path, S18-2 `27fbbcef`); `desktop/src/features/navigation/CommandPalette.test.tsx:187-223,524-584` (bound rows only, remap, disabled rows, first option active, active kept after filtering, blank query, failing Session provider, sync-throw provider) | verified-with-file (jsdom) | No real-browser or screen-reader pass; `aria-keyshortcuts` announcement in each platform's webview/AT is unverified |
| Sidebar shortcut hints | `desktop/src/features/navigation/DesktopSidebar.tsx:115-119,163-166,314,486,497,511,520` (New Session, palette, Settings and both open-project buttons carry the effective chord; Sessions search deliberately does not); `desktop/src/features/navigation/DesktopSidebar.test.tsx:171-204` | verified-with-file (jsdom) | jsdom only; no screen reader announces the attributes, and a remap is tested in unit code, not in a live app |
| Bound shortcut triggers (`aria-keyshortcuts`) | 13 production attribute sites across 8 files after S17-3 `ff545018`: `DesktopSidebar.tsx:314,486,497,511,520`, `Inspector.tsx:287,316`, `CommandPalette.tsx:335`, `TranscriptModePicker.tsx:81`, `OnboardingLaunchpad.tsx:50`, `PaneControls.tsx:67`, `TabStrip.tsx:104`, `ThreadHeader.tsx:189`; tests `DesktopSidebar.test.tsx:171-204`, `InspectorKeyboard.test.tsx:193-200`, `CommandPalette.test.tsx:187-223`, `TranscriptModePicker.test.tsx:65-104`, `OnboardingLaunchpad.test.tsx:51-90`, `ShellChrome.test.tsx:177-212,322-361`, `ThreadHeader.test.tsx:80-105` | verified-with-file (jsdom) | Screen-reader announcement of `aria-keyshortcuts` on each platform is unverified; controls with no global binding (Sessions search, unbound/disabled palette rows, editor-scoped inline chat chord) deliberately carry none |
| Settings placeholder copy consistency | `desktop/src/features/settings/sections/UnavailableSection.tsx:46-64` (same `Not available yet` / `Missing` / `Where to find it today` shape, no controls); `desktop/src/features/settings/settingsSections.tsx:156-205` (five placeholders: Policy, Members, Billing, Activity, Audit log) and `:118-149` (Git & PRs renders the real `GitPanel` for the active Session, honest no-Session note otherwise, availability override at `:239-251`); `desktop/src/features/settings/settingsSectionMeta.ts:163-168` (Identity & access is `available`, backed by `IdentitySection`); `desktop/src/features/settings/settingsSearch.ts:35-269` (search rows match page copy); `desktop/src/features/settings/SettingsDialog.test.tsx:244,259,424,453,486,507` | verified-with-file (jsdom) | No rendered screenshot of the placeholder pages or the Git panel; five sections still have no backing feature in Settings (DESK-01); the identity panel's own control-plane state is not a rendered capture |
| Conversation splitter value semantics | `desktop/src/features/thread/ConversationSplitter.tsx:187-204` (focusable `role="separator"` with `aria-orientation`, `aria-valuemin/max/now/text`; values track drag and resize); `ConversationSplitter.test.tsx:152,170,183` (complete range at the default share, updates while dragging, remeasure on resize) | verified-with-file (jsdom) | jsdom only; no screen-reader check of the separator's value announcements |
| TabStrip tablist structure | `desktop/src/features/shell/TabStrip.tsx:62-109` (`role="tablist"` on the tabs-only container; the new-tab `+` button is a sibling outside it, `aria-keyshortcuts` at `:104`); `ShellChrome.test.tsx:178-202` (tablist holds only tabs; new-tab button beside it) | verified-with-file (jsdom) | jsdom only; no real-browser or screen-reader pass |
| Review split/unified focus retention | `desktop/src/features/inspector/HunkReview.tsx:123-136` (captures `data-hunk-key` before switching view and restores focus after the rebuild; toggle keeps focus when itself focused); `HunkWidget.tsx:35`; `desktop/src/features/inspector/ChangesPanel.test.tsx:592,607` (rendered `diff-split`/`diff-unified` table classes; focused hunk kept across toggle); `desktop/src/features/inspector/HunkReview.test.tsx:173-232` (width default, adaptation, stored preference, idle, collapse) | verified-with-file (jsdom) | jsdom only; no real-browser focus-order pass and no packaged screenshot postdates the fix |
| Module display naming | `Dirgha <Module>` naming in `desktop/src/features/settings/SavvySettings.tsx` (Dirgha Computer Use (Savvy)), `desktop/src/features/computer/ComputerUsePanel.tsx`, `desktop/src/features/computer/savvyBrowserAdapter.ts`, `desktop/src/features/computer/useComputerTask.ts`, `desktop/src/features/controlplane/TraceDrawer.tsx` (Dirgha Guard trace), `desktop/src/features/inspector/VerifyPanel.tsx` and `verifyBundle.ts` (Dirgha Guard trace bundle), `desktop/src/app/i18n.zh-CN.ts`; tests `SavvySettings.test.tsx`, `ComputerUsePanel.test.tsx`, `savvyBrowserAdapter.test.ts` | verified-with-file (jsdom) | Copy consistency only; no platform-localisation review and the zh-CN catalog was updated for the Savvy keys only |
| LSP symbol picker keyboard model | `desktop/src/features/lsp/LspSymbolPicker.tsx:30-32,154-190,252-314` (roving tabindex on source tabs, Home/End on the listbox, `aria-activedescendant`); `desktop/src/features/lsp/__tests__/LspOverlay.test.tsx:240-335` | verified-with-file (jsdom) | No real-browser or screen-reader pass; the ARIA tabs/listbox semantics have not been checked with an assistive technology |
| Dialog focus trap, Escape, focus return | `desktop/src/components/Dialog.tsx:99-155`; `desktop/src/components/Dialog.test.tsx` | verified-with-file (jsdom) | No native webview or screen-reader test |
| Native open, confirm and save dialogs | `desktop/src/rpc/tauriRuntime.ts:52-61,134-160`; `desktop/src-tauri/src/diagnostics.rs:45-54`; `desktop/src-tauri/capabilities/main.json:8-9` | verified-with-file (code) | Dialog appearance and behaviour on each OS not audited |
| Tray model and adapter | `desktop/src/features/notifications/tray.ts`; `os/trayModel.ts`; `os/trayAdapter.ts`; `useDesktopTray.ts`; `desktop/src-tauri/src/notifications.rs` | verified-with-file (unit/adapter) | The native tray is not part of the Linux smoke (`docs/experience/INDUSTRY-STANDARDS.md:54`) |
| Notification center and OS adapter | `desktop/src/features/notifications/osNotifier.ts`; `prefs.ts`; `docs/desktop-notifications.md:92-104` | verified-with-file (unit) | OS permission prompts, toasts and click activation per platform not verified |
| Update policy | `desktop/src/features/settings/updates/updateChannel.ts:120-165,258-277,315-355`; `desktop/src/features/settings/sections/UpdatesCard.tsx` | verified-with-file (unit) | The native updater has an empty `pubkey` and no endpoints (`desktop/src-tauri/tauri.conf.json:50-54`), so no update can be checked or installed in this build |
| Last-window behaviour | `desktop/src/app/window/layoutSnapshot.ts:19-23` (default `keep`); `desktop/src/features/windows/WindowsCard.tsx:296-319`; `requestClose` in `desktop/src/app/window/lifecycle.ts` | verified-with-file (logic) | The native adapter was not exercised on a real window (`docs/release/desktop-window-lifecycle.md:84-89`); the OS's own exit policy may differ |
| Multi-window placement and restore | `desktop/src/app/window/windowPlacement.ts:9-33` (24px cascade, clamped); `windowState.ts`; `layoutRestore.ts`; `docs/release/desktop-window-lifecycle.md:96-97` | verified-with-file (pure logic) | Mixed-DPI desktops may need host correction; no native multi-window run |
| Single instance and deep links | `desktop/src/app/window/singleInstance.ts` (pure parsing/forwarding); `desktop/src-tauri/Cargo.toml:23-28` has no single-instance or deep-link plugin | claimed-unverified | OS-level second launch and `dirgha://` delivery are untested; `docs/release/desktop-multiwindow-recovery.md:64-72` calls the Tauri host the next integration step |
| Window chrome and controls | `desktop/src-tauri/tauri.conf.json:13-24` sets no `decorations`, `titleBarStyle`, `transparent` or `hiddenTitle` keys, so framework-default native chrome applies | verified-with-file (config) | The resulting appearance on any OS has not been captured or reviewed |
| Application menu bar | No application menu is defined in the repository; `Menu` is used only for the tray (`desktop/src-tauri/src/notifications.rs:345`) | missing (gap) | Whatever menu the framework or OS provides by default has not been audited |
| Secondary-window permissions | `desktop/src-tauri/capabilities/main.json:5` targets only the `main` window; no capability is defined for `win-*` labels | missing (gap) | Whether Tauri injects any default IPC permissions into secondary windows was not verified |
| Context menus and file drag-and-drop | No `onContextMenu`/`ContextMenu` or drop/dragover handler in `desktop/src` (scoped grep) | missing (gap) | The webview's default context-menu and drop behaviour per platform is unknown |

## 2. Windows

| Convention | Repo evidence | Status | What is not proven |
|---|---|---|---|
| Window controls and chrome | Native decorations by default (`desktop/src-tauri/tauri.conf.json:13-24`); NSIS bundle (`desktop/src-tauri/tauri.windows.conf.json:1-5`) | verified-with-file (config) | No Windows native UI review or screenshot |
| Menu bar and Alt mnemonics | No application menu defined | missing (gap) | Default menu, Alt access keys and the Edit menu for clipboard chords unverified |
| Tray and notifications | Rust tray (`desktop/src-tauri/src/notifications.rs`); delivered notifications cannot be removed on Windows (`notifications.rs:265-272`) | verified-with-file (code) | No Windows run; toast identity, permission state and tray overflow unverified |
| Installer and updates | NSIS target; signing needs `WINDOWS_CERTIFICATE` (`docs/desktop/RELEASE.md:108-116`); PFX import not proven (`docs/desktop/RELEASE.md:158-163`); empty updater config (`desktop/src-tauri/tauri.conf.json:50-54`) | missing (gap) | No signed installer, SmartScreen reputation, install/uninstall UX or working update channel |
| High Contrast / forced colors | No `forced-colors` media query in `desktop/src/styles` (scoped grep) | missing (gap) | The app has its own contrast theme (`desktop/src/styles/generated-tokens.css:345`) but no explicit response to the Windows system high-contrast mode |
| Display scaling and mixed DPI | `desktop/src/app/window/windowState.ts` clamps to the work area; `docs/release/desktop-window-lifecycle.md:96-97` | claimed-unverified | No test at 125/150/200% or on a mixed-DPI desktop |
| Keyboard conventions | `Alt+F4`, `Alt+Tab`, `Alt+Space`, `Ctrl+Alt+Delete`, `Ctrl+Shift+Escape` reserved (`desktop/src/app/settings/chords.ts:245-253`); Ctrl shortcuts (`docs/experience/KEYBOARD-AND-A11Y.md:47-55`) | verified-with-file (policy) | No Windows keyboard review; Alt mnemonic navigation does not exist |
| WebView2 runtime | `desktop/README.md:101` names Microsoft Edge WebView2 on Windows | verified-with-file (doc) | Runtime bootstrap and its failure UX in the NSIS installer not reviewed |
| Screen reader | None | missing (gap) | No Narrator test or accessibility-tree inspection |

## 3. macOS

| Convention | Repo evidence | Status | What is not proven |
|---|---|---|---|
| Application menu | No native app menu defined in the repository; `Mod+,` is bound in-app (`docs/experience/KEYBOARD-AND-A11Y.md:50`) | missing (gap) | About, Services, Hide, Quit items and their keyboard equivalents unverified |
| Traffic lights and titlebar | Default decorations; no `titleBarStyle`/`hiddenTitle` (`desktop/src-tauri/tauri.conf.json:13-24`) | verified-with-file (config) | Green-button fullscreen, titlebar double-click zoom and appearance not reviewed |
| `⌘Q` / `⌘W` / `⌘M` / `⌘H` | Reserved but not bound (`desktop/src/app/settings/chords.ts:232-236`) | claimed-unverified | Relies on the framework/OS default menu; no test proves it works |
| Dock and second launch | No `ActivationPolicy`/dock code in `desktop/src-tauri/src` (scoped grep); no single-instance plugin (`desktop/src-tauri/Cargo.toml:23-28`) | missing (gap) | Dock reopen, hide/show and second-launch behaviour are not implemented or tested natively |
| Tray icon appearance | Tray is built from the app icon (`desktop/src-tauri/src/notifications.rs`); no `icon_as_template` found | claimed-unverified | Menu-bar light/dark appearance and template rendering not verified |
| Notifications | Delivered notifications cannot be removed on macOS (`desktop/src-tauri/src/notifications.rs:265-272`) | verified-with-file (code) | Permission prompt, Notification Center behaviour and click activation untested |
| File dialogs | Native dialog plugin (`desktop/src/rpc/tauriRuntime.ts:134-160`); save dialog (`desktop/src-tauri/src/diagnostics.rs:45-54`) | verified-with-file (code) | NSOpenPanel/NSSavePanel behaviour and security-scoped paths untested |
| Packaging and updates | `dmg` + `app` (`desktop/src-tauri/tauri.macos.conf.json:1-5`); codesign/notarization unproven (`docs/desktop/RELEASE.md:158-163`); empty updater config | missing (gap) | No signed or notarized build and no update path |
| Fullscreen and zoom | `fullscreen: false` initially (`desktop/src-tauri/tauri.conf.json:22`); no fullscreen handling in `desktop/src` (scoped grep) | claimed-unverified | Native green-button behaviour not audited |
| Deep links | `dirgha://` parsing exists (`desktop/src/app/window/singleInstance.ts`); no deep-link plugin or URL-scheme registration in `desktop/src-tauri/Cargo.toml` or `tauri.conf.json` | missing (gap) | The OS cannot deliver `dirgha://` links yet |
| VoiceOver / accessibility tree | None | missing (gap) | No macOS AX test |

## 4. Linux

| Convention | Repo evidence | Status | What is not proven |
|---|---|---|---|
| Window chrome and window manager | Native decorations by default; AppImage (`desktop/src-tauri/tauri.linux.conf.json:1-5`) | verified-with-file (config) | No review across GNOME, KDE, Wayland or X11 |
| Native launch-to-receipt smoke | `docs/release/desktop-native-e2e.md:8-14` records a pass on `dirgha-server` (Ubuntu 24.04, WebKitGTK 2.52.6) | verified-with-file (documented run) | Used the deterministic stdio stub, not a production model or network; tray, dialogs and updates are not part of it |
| Tray | Rust tray (`desktop/src-tauri/src/notifications.rs`); `desktop/src/features/notifications/os/trayAdapter.ts` | verified-with-file (code) | Whether a given desktop environment shows a tray at all, and how it looks, is unverified |
| Notifications | On Linux (not macOS) an active notification can be removed (`desktop/src-tauri/src/notifications.rs:256-262`) | verified-with-file (code) | No real desktop run |
| File dialogs | Native dialog plugin (`desktop/src/rpc/tauriRuntime.ts:134-160`) | verified-with-file (code) | No portal/GTK dialog check |
| Packaging and updates | AppImage; GPG signing secrets (`docs/desktop/RELEASE.md:108-116`); empty updater config | missing (gap) | No signed AppImage and no working update channel |
| Display scaling | `desktop/src/app/window/windowState.ts`; mixed-DPI caveat (`docs/release/desktop-window-lifecycle.md:96-97`) | claimed-unverified | No fractional-scaling test |
| Keyboard | Ctrl shortcuts (`docs/experience/KEYBOARD-AND-A11Y.md:47-55`); `Ctrl+Alt+F1..F12` reserved (`desktop/src/app/settings/chords.ts:257-264`) | verified-with-file (policy) | No Linux keyboard review |
| Orca / screen reader | None | missing (gap) | No accessibility test |

## 5. Ranked gaps

| Priority | Gap | Evidence in repo | Next concrete step |
|---|---|---|---|
| P0 | No HIG review on any platform; no Windows native runner | `docs/experience/INDUSTRY-STANDARDS.md:17`; `docs/experience/KEYBOARD-AND-A11Y.md:323,343`; `docs/release/desktop-native-e2e.md:8-14` | This checklist is the inventory; it still needs a person on macOS and Windows and a Windows native job |
| P0 | No application menu defined, so clipboard/edit chords rely on webview defaults | `desktop/src-tauri/src/notifications.rs:345` (the only `Menu` use) | Build a Tauri menu per platform (File/Edit/View/Window/Help) and test copy, paste, select-all |
| P0 | Updater unconfigured | `desktop/src-tauri/tauri.conf.json:50-54` | Configure a signed endpoint, or keep the honest not-configured message and hide install actions |
| P0 | Windows packaging and updates unproven | `docs/desktop/RELEASE.md:158-163`; `docs/release/desktop-native-e2e.md:14` | Add a Windows native runner and a signed NSIS smoke |
| P1 | Single instance and deep links are pure logic only | `desktop/src-tauri/Cargo.toml:23-28`; `docs/release/desktop-multiwindow-recovery.md:64-72` | Add the plugins and a two-launch test |
| P1 | Secondary windows have no declared capability | `desktop/src-tauri/capabilities/main.json:5` | Add a capability for `win-*` (or widen the main one), then a native multi-window test |
| P1 | No forced-colors handling | No `forced-colors` query in `desktop/src/styles` | Add a `forced-colors` block and a Windows high-contrast check |
| P1 | Keyboard accessibility evidence is jsdom-only: no screen-reader or real-browser pass for shortcut hints or LSP roving | `desktop/src/features/navigation/CommandPalette.test.tsx:187-279`; `desktop/src/features/navigation/DesktopSidebar.test.tsx:171-204`; `desktop/src/features/thread/ThreadHeader.test.tsx:80-105`; `desktop/src/features/shell/ShellChrome.test.tsx:177-212,322-361`; `desktop/src/features/lsp/__tests__/LspOverlay.test.tsx:240-335`; `docs/validation/desktop-gap-matrix.json` (A11Y-06/07/09) | Run the app under Narrator, VoiceOver and Orca and record what each announces |
| P1 | Settings placeholder pages, the shortcuts cheat sheet and review focus retention have no rendered capture; focus retention is jsdom-only | `desktop/src/features/settings/sections/UnavailableSection.tsx:46-64`; `desktop/src/features/settings/SettingsDialog.test.tsx:507`; `desktop/src/features/navigation/KeyboardShortcutsDialog.tsx`; `desktop/src/features/inspector/ChangesPanel.test.tsx:607` | Capture the placeholder pages, the shortcuts dialog and the split/unified toggle in a real browser/packaged build |
| P1 | Tray icon likely not a macOS template image | `desktop/src-tauri/src/notifications.rs` (no `icon_as_template`) | Set template mode where appropriate and check both menu-bar appearances |
| P1 | No app context menus or file drag-and-drop | No handlers in `desktop/src` (scoped grep) | Add native context menus and a file-drop target, or document their absence |
| P2 | No About panel | No About command in `desktop/src/features/navigation/commands.ts` | Add About with version, licence and notices |
| P2 | No text zoom handling | No zoom handling in `desktop/src` (scoped grep) | Check webview zoom shortcuts per platform |

## 6. What has not been checked

- No HIG review was performed on any platform; no macOS or Windows host was
  used for this document.
- No native macOS accessibility-tree or VoiceOver test exists.
- No platform menu-bar audit exists: the macOS app menu, the Windows Alt menu
  and any Linux global-menu integration are unexamined.
- No Windows native smoke exists; `docs/release/desktop-native-e2e.md:14`
  records that the harness does not run on Windows.
- The native tray is not covered by the Linux smoke.
- No real-browser focus, keyboard-trap or target-size audit exists
  (`docs/experience/KEYBOARD-AND-A11Y.md:315`).
- No screen-reader test covers the `aria-keyshortcuts` hints on sidebar,
  palette rows or the S17-3 bound triggers (tabs, open project, pane toggles,
  transcript picker, review toggle), or the LSP source-tab/listbox roving
  model; those are jsdom assertions only.
- No rendered capture covers the five Settings placeholder pages, the Git &
  PRs panel, the keyboard-shortcuts cheat sheet or the review split/unified
  toggle after the S18-3 focus fix; those are jsdom assertions only.
- No screen-reader check covers the conversation splitter's
  `aria-valuenow`/`aria-valuetext` announcements or the TabStrip tablist
  structure; both are jsdom assertions only.
- No Windows High Contrast / forced-colors test exists.
- No mixed-DPI or multi-monitor native test exists.
- No screen-reader test exists on any platform.
- The mobile surface is outside this desktop checklist. Its approval-sheet
  buttons declare a 48dp minimum (`mobile/src/approvals/sheet.ts:277-285`;
  `mobile/src/approvals/sheet-states.test.ts:398-410`), but no device
  measurement or TalkBack/Switch Access pass exists.
- No signed/notarized macOS or Windows build exists in this worktree, so
  installer and update HIG cannot be assessed.
- The Tauri adapters for windows, single instance, deep links and window state
  are not wired or exercised natively.

## 7. Verification

Run on 2026-12-21 from the worktree root:

- `node scripts/docs-truth.mjs`:

```text
docs-truth: 218 files, 0 unsupported claim(s), 29 allowlisted
```

- `node scripts/check-doc-paths.mjs`:

```text
check-doc-paths: 30 file(s) scanned, 778 path(s) checked, 0 missing, 58 imprecise, 6 exempt (build-output/planned/historical)
```

- `node scripts/check-public-docs.mjs`:

```text
check-public-docs: 217 files, 0 finding(s), 0 allowlisted, 2 exempt
```

- `node scripts/evidence-index.mjs --check`:

```text
evidence-index: docs/EVIDENCE-INDEX.md is current (126 orphans)
```

  The index was regenerated once in this lane after a concurrent commit added
  a test file (954 scanned); orphans stayed at 126 against the 126 budget, so
  `maxOrphans` was not changed. It was regenerated again after the S20/S21 doc
  updates; orphans stayed at 126.

No native run was performed for this document; every row is a static evidence
row plus the caveat in its last column.

Related documents: `docs/experience/INDUSTRY-STANDARDS.md`,
`docs/experience/KEYBOARD-AND-A11Y.md`, `docs/desktop-notifications.md`,
`docs/release/desktop-window-lifecycle.md`,
`docs/release/desktop-multiwindow-recovery.md`,
`docs/release/desktop-native-e2e.md`, `docs/desktop/RELEASE.md`,
`docs/validation/desktop-gap-matrix.json`.
