# Keyboard and accessibility reference

<!-- evidence: mobile/src/a11y/labels.test.ts mobile/src/approvals/sheet-states.test.ts src/tui/__tests__/a11y-themes.test.ts -->

This page is the grounded map of every keyboard shortcut and every
accessibility guarantee that exists in the product today, plus an honest list
of what is **not** yet covered. Every shortcut below was read from source on
2026-12-21 at `main` (`1a9fb6d1`; the S20/S21 rows below at `8fc2687e`, then
`f2e9682e`), updated for the S5 fixes (commit `3da898ab`),
the S6 slash-menu highlight (`cf375388`), the S7 fixes (`6e623dfd`,
`fadd4be2`, `5d4d6400`, `1ed57125`, `27686fa7`, `291ae7cb`, `1613dbe8`), the
S9/S10/S11 work: LSP symbol picker roving tabs/listbox (`d5d547b7`),
sidebar `aria-keyshortcuts` (`cc5e59ba`), lazy-loaded CommandPalette
(`8d47e344`), mobile approval-sheet 48dp targets (`46ae4cd0`), the HIG
checklist (`57061d9e`), the axe plan plus dependency-free semantics test
(`bdea9998`), the TUI journey test (`864066bc`), the Rust conversion plan
plus lokahi-gate parity vectors (`7e220f13`), the S14/S15 palette work:
`aria-keyshortcuts` on bound palette rows (`fbde433f`) and the palette
opening with the first available option active (`a18c50d1`), and the S17/S18
work: remaining bound `aria-keyshortcuts` triggers (`ff545018`), palette
search providers that throw synchronously (`27fbbcef`), review split/unified
focus retention (`19029d39`), and unified `Dirgha <Module>` display naming
with consistent settings placeholder copy (`bc0fe1b1`), and the S20/S21
desktop work: the keyboard-shortcuts cheat sheet and Settings Git & PRs
wiring (`8fc2687e`), ConversationSplitter separator value semantics
(`d44811c5`), the TabStrip tablist structure (`ecf55c6a`) and the
accessible-name fixes with a clean browser axe re-sweep (`f2e9682e`);
nothing here is aspirational.
If a key is only exercised by a test or only described in a doc, the row says
so.

Related documents: [`docs/experience/SCREENS-AND-FLOWS.md`](SCREENS-AND-FLOWS.md),
[`docs/experience/INDUSTRY-STANDARDS.md`](INDUSTRY-STANDARDS.md),
[`docs/CLI-A11Y-THEMES.md`](../CLI-A11Y-THEMES.md),
[`docs/DESIGN.md`](../DESIGN.md).

## Summary counts (from source)

| Surface | Count | Where |
|---|---|---|
| Desktop — global, user-remappable shell chords | **8** | `KEYBINDING_COMMANDS` in `desktop/src/app/settings/keybindings.ts:42-107` |
| Desktop — editor-scoped, user-remappable chord | **1** (default `Mod+K`) | `DEFAULT_INLINE_CHAT_KEYBINDING` in `desktop/src/features/workbench/inlineChat/keybinding.ts:22-27` |
| Desktop — fixed surface-local key behaviours | **48 rows** (table in §1.3) | listed per component below |
| Desktop — `aria-keyshortcuts` attributes | **13** production attribute sites across 8 files: 5 in `desktop/src/features/navigation/DesktopSidebar.tsx:314, 486, 497, 511, 520` (New thread, Command palette, Settings, open-project button and empty-state open-project button), 2 in `desktop/src/features/inspector/Inspector.tsx:287, 316` (review-panel aside and close button), 1 in `desktop/src/features/navigation/CommandPalette.tsx:335` (rendered per bound, enabled palette row), 1 in `desktop/src/features/execution/TranscriptModePicker.tsx:81`, 1 in `desktop/src/features/onboarding/OnboardingLaunchpad.tsx:50`, 1 in `desktop/src/features/shell/PaneControls.tsx:67`, 1 in `desktop/src/features/shell/TabStrip.tsx:104`, 1 in `desktop/src/features/thread/ThreadHeader.tsx:189`; every trigger with a real global binding carries one; unbound controls (Sessions search, unbound/disabled palette rows, editor-scoped inline chat) carry none | verified with `git grep -n aria-keyshortcuts -- desktop/src` |
| CLI/TUI — Ink `useInput` handler sites | **14** files (App, 12 components, 1 scroll hook) | `src/tui/ink/` |
| CLI/TUI — plain-mode approval keys | **4** (`y` `a` `n` `d`) | `src/tui/approval.ts`, `src/tui/ink/components/ApprovalPrompt.tsx` |
| CLI — built-in slash commands | **46** entries (8 with aliases) | `src/cli/slash/manifest.ts` |

---

## 1. Desktop

Platform labels come from one helper: `modKey()` returns `⌘` on macOS and
`Ctrl+` elsewhere (`desktop/src/platform/modKey.ts:10-23`). Handlers accept
either `Ctrl` or `Cmd` (`event.ctrlKey || event.metaKey`); the table shows the
label the UI actually renders on each platform.

### 1.1 Global shell chords (remappable)

Source of truth: `KEYBINDING_COMMANDS` in
`desktop/src/app/settings/keybindings.ts:42-107`. The dispatcher is
`useCommandKeybindings` (`desktop/src/app/useCommandKeybindings.ts:55-75`),
wired in `desktop/src/App.tsx:599-613`. It ignores repeats, IME composition,
events already `defaultPrevented`, and keydowns whose target is a text field
(`INPUT` text-like, `TEXTAREA`, `SELECT`, `contentEditable`).

| Shortcut (Linux/Windows) | Shortcut (macOS) | Action | Source |
|---|---|---|---|
| `Ctrl+K` | `⌘K` | Open command palette — single owner `useCommandKeybindings` (see note) | `keybindings.ts:43-50`; `App.tsx:600-601`; `useCommandKeybindings.ts:21-23, 55-75` |
| `Ctrl+,` | `⌘,` | Open Settings (when already open, re-focuses the Settings search field) | `keybindings.ts:51-58`; `App.tsx:602`; `settingsKeyboard.ts:15-22`; `SettingsDialog.tsx:286-302` |
| `Ctrl+/` | `⌘/` | Show keyboard shortcuts (read-only cheat sheet; toggles) | `keybindings.ts:59-66`; `App.tsx:603-604`; `desktop/src/features/navigation/KeyboardShortcutsDialog.tsx` |
| `Ctrl+N` | `⌘N` | New Session | `keybindings.ts:67-74`; `DesktopSidebar.tsx:259-265` |
| `Ctrl+Shift+O` | `⇧⌘O` | Open project folder | `keybindings.ts:75-82`; `App.tsx:606-608` |
| `Ctrl+B` | `⌘B` | Toggle navigation pane | `keybindings.ts:83-90`; `App.tsx:609` |
| `Ctrl+Shift+B` | `⇧⌘B` | Toggle review panel (inspector) | `keybindings.ts:91-98`; `App.tsx:610-612` |
| `Ctrl+O` | `Ctrl+O` (literal default) | Cycle transcript detail: Normal → Verbose → Summary | `keybindings.ts:99-106`; `desktop/src/features/thread/transcriptMode.ts:50-69` |

**Note on `Ctrl+K` / `⌘K` (resolved in S5, commit `3da898ab`).**
`useCommandKeybindings` is now the **single owner** of `nav.command-palette`
(`useCommandKeybindings.ts:21-23, 55-75`). `DesktopSidebar` no longer listens
for the palette chord and no longer advertises `{modKey()}K` on the Sessions
search field; its window listener handles only `action.new-thread`
(`DesktopSidebar.tsx:240-269`) and ignores `defaultPrevented`, composing and
repeated events. The shell dispatcher still ignores keydowns typed into a text
field, so `Ctrl+K` inside Sessions search stays with the input. Tests pin all
three cases: `useCommandKeybindings.test.tsx` ("owns Ctrl+K: one press calls
the palette once and prevents the default"; "does not toggle the palette for
Ctrl+K typed into the Sessions search field") and
`DesktopSidebar.test.tsx:121-181` (palette opens once, search stays unfocused,
search no longer advertises the chord, `Ctrl+K` inside the field is left to the
input, New Session keeps its own chord). `isCommandPaletteShortcut`
(`CommandPalette.tsx:57-65`) remains a pure predicate used **only by tests**
(`CommandPalette.test.tsx:155-168`), not by the production dispatcher.

**Remapping rules** (`keybindings.ts:120-160, 208-290`; `chords` UI in
`desktop/src/features/settings/sections/KeybindingsSection.tsx`):

- Overrides live in the `keybindings.map` setting; invalid, OS-reserved,
  modifier-less (except `F1`–`F12`), or duplicate chords are refused with a
  message and fall back to the default.
- Capture mode owns the keyboard (`KeybindingsSection.tsx:94-137`):
  `Escape` cancels capture, bare modifier keys are ignored, the next chord is
  validated in one step.
- **Registry alignment (S5, commit `3da898ab`).** Every row renders from
  `KEYBINDING_COMMANDS` and carries `data-command-id`
  (`KeybindingsSection.tsx:252`); `KeybindingsSection.test.tsx`
  ("registry alignment" suite) asserts the rendered IDs, titles, descriptions
  and default chords equal the registry in order, and that labels stay
  registry-driven after a remap.
- The **inline chat** chord is a separate, machine-local preference
  (localStorage key `dirgha.desktop.inlineChatKeybinding.v1`), default
  `Mod+K`, editable in Settings → Sessions
  (`InlineChatKeybindingCard.tsx:49-63`). Inside the editor host it is captured
  with `onKeyDownCapture` and stops propagation, so the command palette does
  not fire behind it (`InlineChatHost.tsx:87-110`).

### 1.2 Dialog, palette, Settings and Escape layering

| Key | Action | Source |
|---|---|---|
| `Tab` / `Shift+Tab` | Wrap focus inside the topmost dialog; focus that escapes is pulled back | `desktop/src/components/Dialog.tsx:111-137` |
| `Escape` | Close exactly the innermost open layer (dialog, popover, floating review panel), not every handler at once; a `busy` dialog ignores it; focus returns to the opener | `desktop/src/app/escapeLayer.ts:17-25`; `Dialog.tsx:99-101, 139-155`; `App.tsx:656-658` |
| `↑` / `↓` | Move selection in the command palette list (cmdk) | `CommandPalette.tsx:292-320, 439-443` |
| `Enter` | Run the highlighted palette command / open file / switch Session | `CommandPalette.tsx:269-277, 354-357, 381-384` |
| `Escape` | Close the palette (via the Dialog layer) | `CommandPalette.tsx:292-298`; `CommandPalette.test.tsx:351` |
| `/` | Focus the Settings search field when Settings is open and focus is not already in an editable control | `desktop/src/features/settings/settingsKeyboard.ts:24-54`; `SettingsDialog.tsx:288-293` |
| `↓` / `↑` in Settings search | Move through results (wraps) | `SettingsDialog.tsx:298-312` |
| `Enter` in Settings search | Open the active result | `SettingsDialog.tsx:313-318` |
| `Escape` in Settings search | Clear the query and stay in Settings (stops propagation) | `SettingsDialog.tsx:319-325` |
| `Escape` in Sessions search | Clear and blur the field without dismissing an outer layer (`preventDefault` + `stopPropagation`) | `desktop/src/features/navigation/DesktopSidebar.tsx:299-312` |

The Settings search input is an ARIA combobox with `aria-expanded`,
`aria-controls`, `aria-activedescendant` and a `role="listbox"` result list
(`SettingsDialog.tsx:390-403, 446-453`). The command palette uses cmdk's
listbox semantics inside the shared `Dialog` (`role="dialog"`,
`aria-modal`, labelled; `CommandPalette.tsx:292-320`).

**Palette initial active option (S15, `a18c50d1`).** On open, `CommandPalette`
leaves `selectedValue` empty so cmdk's own registration pass marks the first
available (non-disabled) option active, and it no longer resets the selection
on every query change, so filtering keeps an active option
(`CommandPalette.tsx:154-183`). `CommandPalette.test.tsx:236-279` pins both
cases ("opens with the first available option active", "keeps an active option
after filtering").

**Palette provider failure handling (S18-2, `27fbbcef`).** `CommandPalette`
invokes each search provider inside `Promise.resolve().then(...)`
(`CommandPalette.tsx:195-228`), so a provider that throws synchronously follows
the same rejection path as an async failure: the file provider surfaces the
explicit "File index is unavailable." status and a failing Session provider
clears its rows without closing the palette. Blank or whitespace-only queries
return before either provider is called (`CommandPalette.tsx:187-194`). Tests:
`CommandPalette.test.tsx:524-584` ("does not query providers for an empty or
whitespace query", "clears session results gracefully when the session provider
fails", "handles a provider that throws synchronously") and
`paletteProviders.test.ts:173` ("returns empty for a blank query without loading
the file index").

### 1.3 Surface-local keys (fixed, not remappable)

| Surface | Key | Action | Source |
|---|---|---|---|
| Composer | `Enter` | Send; while a Turn runs, steer or queue according to the busy-Enter preference | `desktop/src/features/execution/Composer.tsx:527-542` |
| Composer | `Ctrl/Cmd+Enter` | While busy, perform the other verb (queue ↔ steer) | `Composer.tsx:532-540` |
| Composer | `Shift+Enter` | Insert a newline (textarea default; Enter handler excludes Shift) | `Composer.tsx:526-530` |
| Composer | `↑` | Browse older prompt history when the prompt is empty or already browsing | `Composer.tsx:543-551` |
| Composer | `↓` | Browse newer prompt history while browsing | `Composer.tsx:552-560` |
| Composer | `Escape` | Cancel active dictation | `Composer.tsx:466-470` |
| Composer slash menu | `↑` / `↓` | Move the active command option (clamped at ends; resets on prompt edit; active option scrolled into view) | `Composer.tsx:411-432, 478-498` |
| Composer slash menu | `Enter` / `Tab` | Accept the active command into the prompt and close the menu (next `Enter` submits); a fully typed command runs instead of re-completing (S13 `4a60c08a`) | `Composer.tsx:499-524` |
| Composer slash menu | `Escape` / `Shift+Tab` | Dismiss the menu without sending; editing the prompt reopens matching suggestions | `Composer.tsx:472-476, 499-507` |
| Composer slash menu (ARIA) | — | Textarea exposes `aria-controls` (menu id) and `aria-activedescendant` (active option id); menu is `role="listbox"` with `role="option"` and `aria-selected={index === active}`; active option highlighted via `[aria-selected="true"]` in CSS (S6 `cf375388`) | `Composer.tsx:632-655`; `Composer.module.css:278-279` |
| Pending queue row | `Alt+↑` / `Alt+↓` | Move the focused queued message up/down; result announced in a polite live region | `desktop/src/features/execution/queue/PendingQueue.tsx:133-151, 251` |
| Pending queue edit | `Enter` / `Escape` | Save / cancel editing a queued message | `PendingQueue.tsx:112-131` |
| Review panel (Changes) | `j` or `n` / `k` or `p` | Next / previous change | `desktop/src/features/inspector/useReviewKeyboard.ts:41-80` |
| Review panel (Changes) | `a` / `r` | Accept / reject the focused hunk | `useReviewKeyboard.ts:81-91` |
| Review panel (Changes) | `]` / `[` | Next / previous file | `useReviewKeyboard.ts:92-96` |
| Review panel (Changes) | `c` | Collapse / expand the active file | `useReviewKeyboard.ts:97-102` |
| Review panel (Changes) | `Escape` | Move focus back to the active file header | `useReviewKeyboard.ts:103-107` |
| Inspector editor (Monaco) | `F12` | Go to definition | `desktop/src/features/workbench/LocalMonacoEditor.tsx:171-179` |
| Inspector editor (Monaco) | `Shift+F12` | Find references | `LocalMonacoEditor.tsx:180-188` |
| Inspector editor (Monaco) | `Ctrl/Cmd+Shift+O` | Go to symbol | `LocalMonacoEditor.tsx:189-200` |
| Inspector editor (Monaco) | `Ctrl/Cmd+click` | Go to definition (mouse path) | `LocalMonacoEditor.tsx:202-218`; `editorNavigation.ts:52-55` |
| Inspector files (next-edit suggestion) | `Tab` / `Escape` | Accept / dismiss the suggestion | `desktop/src/features/inspector/FilesPanel.tsx:312-327, 430` |
| Inspector tab strip | `→` / `←` / `Home` / `End` | Roving tabindex (selected tab `tabIndex=0`, others `-1`), activation + focus move; tabs carry `aria-controls="inspector-panel"`, panel is `role="tabpanel"` with `aria-labelledby`; aside and close button carry `aria-keyshortcuts` from the live `view.toggle-inspector` binding; strip scrolls horizontally with edge fade and scrolls the selected tab into view on every change (S7 `5d4d6400`) | `desktop/src/features/inspector/Inspector.tsx:96-110, 202-218, 223-235, 284-327`; `Inspector.module.css:12-73`; tests `InspectorKeyboard.test.tsx` |
| LSP symbol picker | `←` / `→` / `Home` / `End` on source tabs; `↓` / `↑` / `Home` / `End` / `Enter` / `Escape` on the symbol listbox | Switch source tab (roving `tabIndex` 0/-1, focus follows), move/jump to first/last/select/close on the listbox (`aria-activedescendant`) | `desktop/src/features/lsp/LspSymbolPicker.tsx:154-190, 242-266, 299-313` (S9 `d5d547b7`); tests `LspOverlay.test.tsx:240` ("uses a roving tabindex on the source tabs with arrow, Home and End keys"), `:310` ("supports Home and End on the symbol listbox") |
| LSP results panel | `↓` / `↑` / `Home` / `End` / `Enter` / `Escape` | Same listbox pattern | `desktop/src/features/lsp/LspResultsPanel.tsx:71-102, 133-140` |
| Scope selector | `↑` / `↓` | Move within the active level | `desktop/src/features/scope/ScopeSelector.tsx:212-246` |
| Scope selector | `←` / `→` | Move between scope levels (project → workspace) | `ScopeSelector.tsx:224-228` |
| Scope selector | `Home` / `End` / `Enter` / `Space` / `Escape` | First / last / choose / choose / close | `ScopeSelector.tsx:214-243` |
| Sessions tree | `↓` / `↑` / `Home` / `End` | Move row focus | `desktop/src/features/navigation/SessionTree.tsx:160-187` |
| Sessions tree | `→` / `←` | Expand / collapse branch (or jump to parent) | `SessionTree.tsx:190-206` |
| Sessions tree | `Enter` | Open the focused Session | `SessionTree.tsx:207-210` |
| Notifications inbox list | `↓` / `↑` / `Home` / `End` | Move focus between rows | `desktop/src/features/notifications/inbox/NotificationInboxPage.tsx:212-233` |
| Notification row | `Enter` / `Delete` | Open / dismiss | `desktop/src/features/notifications/inbox/NotificationRow.tsx:92-100` |
| Enterprise tabs | `→` / `←` / `Home` / `End` | Roving tab focus and activation | `desktop/src/features/enterprise/EnterpriseSurfacesPage.tsx:177-188` |
| Recommendation cards | `→` / `↓` and `←` / `↑` | Move between cards | `desktop/src/features/recommendations/RecommendationCards.tsx:94-108` |
| Recommendation cards | `Escape` | Dismiss the focused card | `RecommendationCards.tsx:109-114` |
| Conversation splitter | `←` / `↑` and `→` / `↓` | Decrease / increase width by the slider step | `desktop/src/features/thread/conversationWidthResize.ts:103-119`; `ConversationSplitter.tsx:142-147` |
| Conversation splitter | `Home` / `End` | Minimum / maximum share | `conversationWidthResize.ts:112-115` |
| Plan review comment edit | `Enter` / `Escape` | Save / cancel the edit | `desktop/src/features/plan/PlanReview.tsx:178-181` |
| Plan review new comment | `Enter` | Add the comment | `PlanReview.tsx:245-247` |
| Plan progress popover | `Escape` | Close the popover | `desktop/src/features/thread/PlanProgress.tsx:87-92` |
| Preset picker | `Escape` | Close the picker | `desktop/src/features/presets/PresetPicker.tsx:49-51` |
| Agent panel Session field | `Enter` | Refresh | `desktop/src/features/agents/AgentPanelPage.tsx:437-442` |
| Control-plane connection form | `Enter` | Submit the base URL | `desktop/src/features/controlplane/ConnectionPanel.tsx:100-102` |
| Inline chat popover | `Enter` / `Shift+Enter` | Send (unless streaming) / newline | `desktop/src/features/workbench/inlineChat/InlineChatPopover.tsx:74-85` |
| Inline chat popover | `Ctrl/Cmd+Enter` | Accept the proposal when one is shown | `InlineChatPopover.tsx:79-82` |
| Inline chat popover | `Escape` | Close the popover (Dialog layer) | `InlineChatPopover.tsx:76, 101-113` |
| Inline chat keybinding card | `Escape` | Cancel chord capture | `desktop/src/features/settings/sections/InlineChatKeybindingCard.tsx:49-63` |

**Splitter value semantics (S21-1, `d44811c5`).** The conversation splitter
is a focusable `role="separator"` value-range widget: `aria-valuemin` and
`aria-valuemax` come from the shared split bounds, and `aria-valuenow` /
`aria-valuetext` track the live width share through drag and resize
(`ConversationSplitter.tsx:187-204`; bounds in `conversationWidthResize.ts`).
`ConversationSplitter.test.tsx:152` ("exposes a complete value range,
measuring the default share"), `:170` ("updates aria-valuenow while dragging")
and `:183` ("remeasures the default share when the workspace is resized")
assert the attributes and their updates. This clears the
`aria-required-attr` findings the S20 real-browser sweep attributed to the
separator (7 nodes); the S21 re-sweep (`f2e9682e`) reports 0 violations.

**TabStrip tablist structure (S21-2, `ecf55c6a`).** `role="tablist"` now sits
on the tabs container that holds only the `role="tab"` buttons, and the
new-tab `+` button is a sibling outside it (`TabStrip.tsx:62-109`), so the
tablist no longer has a non-tab child. `ShellChrome.test.tsx:178` ("keeps the
tablist tabs-only and the new-tab button beside it") asserts the structure.
This clears the S20 `aria-required-children` findings (19 nodes); the S21
re-sweep (`f2e9682e`) reports 0 violations.

**Review focus retention (S18-3, `19029d39`).** Switching the review view
between split and unified rebuilds the diff table and remounts every hunk
widget. `HunkReview.chooseView` reads the focused hunk's `data-hunk-key` before
the switch and re-focuses that hunk after the re-render; when the toggle button
itself holds focus it keeps focus, so repeated activation still works
(`HunkReview.tsx:123-136`; `HunkWidget.tsx:35` carries the key). Tests:
`ChangesPanel.test.tsx:607` ("keeps the reviewer's hunk focused when the view
mode changes"), `ChangesPanel.test.tsx:592` ("renders every file in the
selected view, not just a pressed toggle", asserting react-diff-view's
`diff-split`/`diff-unified` table class) and `HunkReview.test.tsx:173-232`
(width default, container-width adaptation, stored preference, idle surface,
collapsed-header retention).

**Approval card.** The desktop approval card has no shortcut handler of its
own; it is a labelled region (`aria-label="Approval required"`) with native
buttons, so `Tab` / `Enter` / `Space` work through the browser, and the
outcome is announced in a `role="status" aria-live="polite" aria-atomic="true"`
region (`desktop/src/features/execution/ApprovalCard.tsx:122, 149-173`). It is
not a modal and does not steal focus.

**Shortcut hints.** Shortcuts are shown as `<kbd>` text in the sidebar
(`{modKey()}N`; the Sessions search field no longer advertises `{modKey()}K`
since S5), the palette rows (`command.keybinding`), the composer hint
(`↵ queue · {{modKey}}↵ steer`), and the inline-chat header. Programmatic
`aria-keyshortcuts` now exists on **13** production attribute sites across 8
files, each computed from the live effective binding and omitted when the
command has no valid binding. S17-3 (`ff545018`) added the remaining triggers
whose chords are real bindings:

- `DesktopSidebar.tsx:314, 486, 497, 511, 520` — New thread, Command palette,
  Settings, open-project button and empty-state open-project button;
  `DesktopSidebar.test.tsx:171-204` asserts default chords, remap, and that the
  Sessions search button deliberately carries none (S9 `cc5e59ba`; open-project
  added S17-3).
- `Inspector.tsx:287, 316` — review-panel aside and close button from
  `view.toggle-inspector`; `InspectorKeyboard.test.tsx:193-200`.
- `CommandPalette.tsx:335` — every bound, enabled palette row
  (`ariaShortcutFor`, `CommandPalette.tsx:105-117`); omitted for unbound or
  disabled rows; `CommandPalette.test.tsx:187-223` (S14 `fbde433f`).
- `TranscriptModePicker.tsx:81` — transcript-detail `<select>` from
  `view.transcript-cycle`; `TranscriptModePicker.test.tsx:65-104` (default,
  remapped, live remap, macOS `Meta`).
- `OnboardingLaunchpad.tsx:50` — Open project folder from
  `action.open-project`; `OnboardingLaunchpad.test.tsx:51-90`.
- `PaneControls.tsx:67` — sidebar toggle from `view.toggle-sidebar`;
  `ShellChrome.test.tsx:322-361`.
- `TabStrip.tsx:104` — new-tab button from `action.new-thread`;
  `ShellChrome.test.tsx:177-212`.
- `ThreadHeader.tsx:189` — review toggle from `view.toggle-inspector`;
  `ThreadHeader.test.tsx:80-105`.

Triggers with a real global binding are now covered. Remaining controls
deliberately carry **no** attribute because there is no global binding to
advertise: the Sessions search button, palette rows whose command is unbound or
disabled, and the editor-scoped inline-chat chord (a machine-local preference
in `dirgha.desktop.inlineChatKeybinding.v1`, not a `KEYBINDING_COMMANDS` entry).
See Gaps P1-3.

**Keys that exist only in tests or docs.** `Ctrl/Cmd+Shift+P` appears as a
remap fixture in `useCommandKeybindings.test.tsx:34-41` and
`app/settings/keybindings.test.ts:185-188`; `Ctrl+J`, `Ctrl+Shift+J`,
`Ctrl+Alt+Delete`, `Ctrl+Shift+T/S/R` are validation fixtures in
`KeybindingsSection.test.tsx` and `keybindings.test.ts:224-229`. None is a
shipped default. `keyToLspAction` (`editorNavigation.ts:28-44`) is a pure
helper covered by `editorNavigation.test.ts`; the live F12 / Shift+F12 /
`Ctrl/Cmd+Shift+O` bindings are the Monaco actions registered in
`LocalMonacoEditor.tsx:171-200`.

---

## 2. CLI and TUI

### 2.1 Plain / screen-reader mode

Entered by `--plain`, `DIRGHA_PLAIN=1`, `DIRGHA_SCREEN_READER=1`, `TERM=dumb`,
or `screenReaderMode: true`. It bypasses the Ink TUI and uses the readline
path: no ANSI escapes, no spinner, no alternate screen, literal `[tool]`
labels (`src/tui/plain.ts:29-46, 63-131`; full guarantee table in
[`docs/CLI-A11Y-THEMES.md`](../CLI-A11Y-THEMES.md) §"Plain / screen-reader mode").
The plain-mode keyboard hints are literal strings in
`src/tui/plain.ts:16-21`: type and press `Enter`, `/` commands with `/help`,
`Ctrl+C` cancels an active turn and twice at an empty prompt exits.

`docs/CLI-A11Y-THEMES.md:80-88` publishes the canonical CLI keyboard
reference: `Enter` send, `Esc` cancel turn or clear line, `Ctrl+C` cancel /
exit, `/help`, `/theme [name]`.

### 2.2 Approval prompt

| Surface | Key | Decision | Source |
|---|---|---|---|
| Plain TUI approval (`src/tui/approval.ts`) | `y` | Approve once | `src/tui/approval.ts:6-8, 42-77` |
| Plain TUI approval | `a` | Approve for this session (in-memory allowlist) | `approval.ts:63-66` |
| Plain TUI approval | `n` | Deny once | `approval.ts:70-71` |
| Plain TUI approval | `d` | Deny all for the session | `approval.ts:67-69` |
| Plain TUI approval | empty / EOF / unknown / timeout (default 45 s) | **Deny** (fail closed) | `approval.ts:26, 53-76` |
| Ink `ApprovalPrompt` | `y` / `a` / `n` / `d` (either case) | Same four decisions | `src/tui/ink/components/ApprovalPrompt.tsx:42-47` |
| Ink `ApprovalPrompt` | `Enter` or `Escape` | **Deny** (fail closed) | `ApprovalPrompt.tsx:47` |

### 2.3 Ink TUI keys

App-level (`src/tui/ink/App.tsx`):

| Key | Action | Source |
|---|---|---|
| `Esc` | Innermost first: close open overlay (except `@file` which handles its own), dismiss recommendation cards when idle, abort the running turn, else clear draft text (skipped in vim mode) | `App.tsx:1476-1494` |
| `Tab` / `Shift+Tab` | Cycle recommendation cards when idle, input empty and no overlay | `App.tsx:1498-1504` |
| `Ctrl+C` | Abort the running turn; at an empty idle prompt, second press within 1.5 s exits | `App.tsx:1510-1516`; `components/InputBox.tsx:422-447` |
| `End` / `Ctrl+End` | Scroll transcript to the live tail (`Ctrl+End` required while input is focused) | `App.tsx:1524-1529` |
| `PageUp` / `PageDown` | Scroll transcript up / down by a page (while input is focused, only `Ctrl+PageUp` / `Ctrl+PageDown` are intercepted) | `src/tui/ink/use-transcript-scroll.ts:104-121` |
| `Alt+M` | Toggle render-metrics display in the status bar | `App.tsx:573-577` |

Prompt input (`src/tui/ink/components/InputBox.tsx`):

| Key | Action | Source |
|---|---|---|
| `Enter` | Submit (also submits in vim NORMAL mode) | `InputBox.tsx:489-493` |
| `↑` / `↓` | Prompt history when idle; while busy with an empty prompt, `↑` pulls the last queued message back for editing | `InputBox.tsx:332-342, 353-390` |
| `Alt+↑` / `Alt+↓` | Reorder the most recently queued message while busy | `InputBox.tsx:318-328` |
| `Ctrl+Y` | Toggle YOLO / approve-all request (works while busy) | `InputBox.tsx:308-311` |
| `Ctrl+T` | Toggle whether the next submission steers the running turn or waits (works while busy) | `InputBox.tsx:312-317` |
| `Ctrl+M` | Model picker overlay | `InputBox.tsx:456-460` |
| `Ctrl+H` | Help overlay | `InputBox.tsx:461-464` |
| `?` | Help overlay when the input is empty | `InputBox.tsx:465-468` |
| `Ctrl+U` | Request self-upgrade | `InputBox.tsx:449-453` |
| `Ctrl+E` | Expand / collapse a pasted block | `InputBox.tsx:471-477` |
| `Esc` | With `vimMode: true`: leave INSERT/VISUAL for NORMAL | `InputBox.tsx:480-486` |
| Vim keys (opt-in `vimMode`) | NORMAL/VISUAL motions and operators (`i a o v h j k l w b e 0 $ x d y p u / : q`, `dd dw yy`) | `InputBox.tsx:487-522`; `components/vim-bindings.ts:58, 221-431` |

Overlays and pickers:

| Surface | Keys | Source |
|---|---|---|
| Slash autocomplete | `↑` / `↓` move, `Tab` or `Enter` accept, `Esc` cancel | `components/SlashComplete.tsx:103-111` |
| `@file` autocomplete | `↑` / `↓` move, `Tab` or `Enter` accept, `Esc` cancel | `components/AtFileComplete.tsx:136-140` |
| Help overlay | Type to filter, `↑` / `↓` or `j` / `k` scroll, `PageUp` / `PageDown` ±10, `Backspace`/`Delete` edit filter, `Esc` or `q` close | `components/HelpOverlay.tsx:80-95` |
| Model picker | `↑` / `↓` or `Ctrl+P` / `Ctrl+N`, `Enter` select, `Esc` close, type to filter | `components/ModelPicker.tsx:128-175` |
| Provider / company pickers | Same list pattern | `components/ProviderPicker.tsx:68-101`; `components/OpenRouterCompanyPicker.tsx:68-107` |
| Theme picker | `↑` / `↓` or `k` / `j`, `Enter` select, `Esc` or `q` close | `components/ThemePicker.tsx:34-38` |
| Sandbox picker | `↑` / `↓` or `k` / `j`, `Enter` select, `Esc` or `q` close | `components/SandboxPicker.tsx:61-75` |
| Key-set overlay | `Esc` cancel, `Ctrl+H` backspace, `Enter` save | `components/KeySetOverlay.tsx:38-47` |
| Model-switch prompt | `y` accept failover model, `n` reject, `p` open picker (either case) | `components/ModelSwitchPrompt.tsx:28-36` |

The Help overlay's own shortcut list (`KEYBOARD_SHORTCUTS` in
`HelpOverlay.tsx:36-58`) is synced with the live handlers as of S7
(`291ae7cb`): it covers `Enter`, `Ctrl+C`, `Ctrl+M`, `Ctrl+H`, `?`, `Ctrl+U`,
`Ctrl+Y`, `Ctrl+T`, `Ctrl+E`, `Alt+M`, `Alt+↑/↓`, `↑/↓` history, `Tab` /
`Shift+Tab`, `PgUp`/`PgDn`, `End`/`Ctrl+End`, `Esc`, `i`, approval
`y`/`a`/`n`/`d`, failover `y`/`n`/`p`, model-picker keys and theme/sandbox
picker keys. `src/tui/__tests__/help-overlay.test.tsx` asserts every entry
renders, that the wired keys are present and that there are no duplicates.

### 2.4 Slash commands (navigation / help related)

`src/cli/slash/manifest.ts` registers **46** built-in slash commands; 8
declare aliases. The navigation and help commands a keyboard user needs first:

| Command | Alias | Purpose | Manifest line |
|---|---|---|---|
| `/help` | `?` | Show every slash command | `manifest.ts:41-46` |
| `/theme` | — | Pick TUI theme (incl. high-contrast / colour-blind-safe / monochrome) | `manifest.ts:181-185` |
| `/clear` | — | Clear the transcript (on-disk session preserved) | `manifest.ts:47-51` |
| `/exit` | `quit` | Exit the REPL | `manifest.ts:123-128` |
| `/history` | — | Show prompts from the current session | `manifest.ts:129-133` |
| `/resume` | — | Resume a prior session by id (or list) | `manifest.ts:140-144` |
| `/rewind` | `checkpoints` | Restore workspace + transcript to a turn checkpoint | `manifest.ts:145-150` |
| `/session` | — | Session management: list / load / rename / branch | `manifest.ts:176-180` |
| `/status` | — | Runtime status: model, provider, context %, session, uptime | `manifest.ts:77-81` |
| `/compact` | — | Summarise older turns to free context budget | `manifest.ts:97-101` |
| `/mode` | — | Show or switch execution mode (`plan\|act\|yolo\|verify\|ask`) | `manifest.ts:118-122` |
| `/models` | `mod` | List models and optionally switch | `manifest.ts:35-40` |
| `/config` | — | Show or edit `DIRGHA.md` | `manifest.ts:223-227` |

The full list is the `builtinSlashCommandManifest` array
(`src/cli/slash/manifest.ts:24-263`); the Help overlay renders it grouped and
filterable.

---

## 3. Accessibility evidence audit

The screen-by-screen audit and original S20/S21 evidence below are retained
as history. The refreshed axe rows and P0 status table record the current
integrated follow-ups without treating them as whole-application WCAG
conformance.

| Area | Status | Evidence in repo | Honest limit |
|---|---|---|---|
| Token contrast gate | **Verified, in CI** | `scripts/design-conformance.mjs` (`contrastChecks` at `:172-239`); 7 semantic palettes (`light, dark, paper, midnight, sand, sand-dark, contrast`) × **518 contrast pairs**, 0 failures, re-computed from `design/tokens.json` on 2026-12-21; CLI `mono-dark`/`mono-light` included; runs in `.github/workflows/ci-heavy.yml:89-90` (`node scripts/design-conformance.mjs --check`) | Covers semantic palettes + CLI mono themes only, not web console or mobile palettes. `docs/experience/INDUSTRY-STANDARDS.md` now records the CI wiring (reconciled in S7 `1613dbe8`). |
| CLI a11y themes | **Verified** | `src/tui/__tests__/a11y-themes.test.ts`; `docs/CLI-A11Y-THEMES.md` | Contrast/plain-output assertions, not a screen-reader run |
| Desktop keyboard/keybinding unit tests | **Verified** | 288 test files under `desktop/src`; **30** contain `keyDown`/`KeyboardEvent`; named keyboard suites: `app/settings/keybindings.test.ts`, `app/useCommandKeybindings.test.tsx`, `features/settings/settingsKeyboard.test.ts`, `features/settings/sections/KeybindingsSection.test.tsx`, `features/workbench/inlineChat/keybinding.test.ts`, `features/inspector/InspectorKeyboard.test.tsx`, `features/lsp/__tests__/LspOverlay.test.tsx`, `features/execution/TranscriptModePicker.test.tsx`, `features/thread/ThreadHeader.test.tsx`, `features/onboarding/OnboardingLaunchpad.test.tsx`, `features/shell/ShellChrome.test.tsx`; slash-menu keys in `features/execution/Composer.test.tsx:153-256`; Ctrl+K ownership in `features/navigation/DesktopSidebar.test.tsx:121-181` and sidebar `aria-keyshortcuts` at `:171-204`; review focus retention in `features/inspector/ChangesPanel.test.tsx:607` and `features/inspector/HunkReview.test.tsx:173-232`; focus trap / Escape / return focus in `components/Dialog.test.tsx`; narrow-width Settings rules in `features/settings/SettingsDialog.test.tsx:644-660` | jsdom only — no real-browser focus or keyboard-trap audit; the Settings narrow-width test asserts CSS text, not rendered layout |
| Desktop ARIA in component tests | **Verified (component level)** | **44** test files assert `aria-*` attributes; **107** query by role; e.g. `SettingsDialog.test.tsx`, `CommandPalette.test.tsx`, `LspOverlay.test.tsx`, `ScopeSelector.test.tsx`, `EnterpriseSurfacesPage.test.tsx`, `InspectorKeyboard.test.tsx`, `ThreadHeader.test.tsx`, `ShellChrome.test.tsx`, `OnboardingLaunchpad.test.tsx`, `desktop/src/features/__tests__/a11y-semantics.test.tsx` (dependency-free role/name coverage, S11 `bdea9998`) | Component-level tests pass. The S20 real-browser axe sweep found ARIA structure/name violations in the rendered shell (`aria-required-attr`, `aria-required-children`, `label-content-name-mismatch`); S21 (`d44811c5`, `ecf55c6a`, `f2e9682e`) fixed the checked splitter, tab-list and label/name violations covered by those commits; See `desktop/evidence/a11y/axe-browser-report.json` and `docs/experience/A11Y-AXE-PLAN.md` |
| `aria-keyshortcuts` coverage | **Verified (jsdom) — all bound triggers covered (S5 + S9 + S14 + S17-3 `ff545018`)** | **13** production attribute sites across 8 files: `DesktopSidebar.tsx:314, 486, 497, 511, 520` (New thread, Command palette, Settings, open-project button + empty-state open-project button; from the live registry, remap asserted), `Inspector.tsx:287, 316` (review-panel aside + close button), `CommandPalette.tsx:335` (per bound, enabled palette row, omitted when unbound or disabled), `TranscriptModePicker.tsx:81`, `OnboardingLaunchpad.tsx:50`, `PaneControls.tsx:67`, `TabStrip.tsx:104`, `ThreadHeader.tsx:189`; tests `DesktopSidebar.test.tsx:171-204`, `InspectorKeyboard.test.tsx:193-200`, `CommandPalette.test.tsx:187-223`, `TranscriptModePicker.test.tsx:65-104`, `OnboardingLaunchpad.test.tsx:51-90`, `ShellChrome.test.tsx:177-212, 322-361`, `ThreadHeader.test.tsx:80-105` | jsdom only — no screen-reader or real-browser announcement pass; unbound controls (Sessions search, unbound/disabled palette rows, editor-scoped inline chat chord) deliberately carry none |
| Composer slash menu keyboard + ARIA | **Verified (unit)** | `Composer.tsx:411-432, 466-524, 632-655`; `Composer.test.tsx:144-256` (open, `↑`/`↓`, `Enter` accept then submit, `Escape` dismiss, `Tab` complete, click); active highlight CSS `Composer.module.css:278-279` (S6 `cf375388`, on main) | jsdom only; no real screen-reader pass |
| Inspector tabs roving + ARIA | **Verified (unit); overflow fixed S7** | `Inspector.tsx:96-110, 202-218, 223-235, 284-327`; `InspectorKeyboard.test.tsx` (roving tabindex, `←`/`→`/`Home`/`End`, click selection, `aria-keyshortcuts`); S7 `5d4d6400`: `Inspector.module.css:12-73` (`.tabs` horizontal scroll, thin scrollbar, edge fade, `prefers-reduced-motion` override) and `Inspector.tsx:223-235` (`scrollIntoView` on every tab change, instant on restored tab) | No unit test pins the `scrollIntoView` reveal; no fresh rendered screenshot — `desktop/evidence/responsive-matrix/INDEX.md` predates the fix |
| Transcript-mode hint remap | **Fixed (S7 `1ed57125`, `27686fa7`; S17-3 `ff545018`)** | `TranscriptModePicker.tsx:14-70` reads the effective chord for `view.transcript-cycle` through `effectiveKeybinding` + `useSyncExternalStore` and appends it to the label in the `title` (label itself carries no chord); the `<select>` also carries `aria-keyshortcuts` from the same binding (`:81`, S17-3); `TranscriptModePicker.test.tsx:60-117` covers default chord, remapped chord, live remap while mounted, macOS glyphs, translated label and mode change; unused hardcoded `composer.transcript.title` key removed from `i18n.zh-CN.ts` (`27686fa7`, label now at `:1051`) | Hint is in the `title` tooltip plus the `aria-keyshortcuts` attribute; no real-browser/screen-reader pass |
| Palette provider failure handling | **Fixed (S18-2 `27fbbcef`)** | `CommandPalette.tsx:187-228` returns before calling providers for blank/whitespace queries and invokes providers inside `Promise.resolve().then(...)`, so a synchronous throw takes the same rejection path as an async failure (file provider shows "File index is unavailable.", Session provider clears rows); `CommandPalette.test.tsx:524-584` (blank query, failing Session provider, sync-throw provider); `paletteProviders.test.ts:173` (blank query returns empty without loading the file index) | jsdom only; no real-browser or packaged-app check |
| Review split/unified focus retention | **Fixed (S18-3 `19029d39`)** | `HunkReview.tsx:123-136` captures the focused hunk's `data-hunk-key` (`HunkWidget.tsx:35`) before switching view and restores focus after the rebuild; the toggle keeps focus when itself focused; `ChangesPanel.test.tsx:607` ("keeps the reviewer's hunk focused when the view mode changes"); `ChangesPanel.test.tsx:592` asserts rendered `diff-split`/`diff-unified` table classes; `HunkReview.test.tsx:173-232` (width default, adaptation, stored preference, idle, collapse) | jsdom only; no real-browser focus pass and no packaged screenshot postdates the fix |
| Settings placeholder honesty + module display naming | **Fixed (S18-4/S18-5 `bc0fe1b1`); Git & PRs backed (S20-4 `8fc2687e`)** | `UnavailableSection.tsx:46-64` renders the same four parts for every placeholder (`Not available yet`, `Missing`, `Where to find it today`, no controls); `settingsSections.tsx:156-205` binds the five remaining placeholders (Policy, Members, Billing, Activity, Audit log) with distinct copy pointing at the Enterprise workspace / General diagnostics; Git & PRs renders the real `GitPanel` for the active Session (the same panel as the Inspector git tab) with an honest no-Session note otherwise (`settingsSections.tsx:118-149`), and an availability override marks it `available` in the dialog while `settingsSectionMeta.ts:115-121` stays conservative for the palette (`settingsSections.tsx:239-251`); Identity & access is backed by `IdentitySection` (`settingsSectionMeta.ts:163-168`); `settingsSearch.ts:35-269` search rows match the page copy; tests `SettingsDialog.test.tsx:424` (real Git panel with an active Session), `:453` (no-Session note), `:259` (every placeholder search row points at a real surface), `:486` (honest placeholders, no buttons), `:507` (same label shape, distinct where-lines); module names unified as `Dirgha <Module>` (Savvy → Dirgha Computer Use (Savvy), Lokahi → Dirgha Guard) in `SavvySettings.tsx`, `ComputerUsePanel.tsx`, `savvyBrowserAdapter.ts`, `TraceDrawer.tsx`, `VerifyPanel.tsx`, `i18n.zh-CN.ts`; tests `SavvySettings.test.tsx`, `ComputerUsePanel.test.tsx`, `savvyBrowserAdapter.test.ts` | jsdom only; no rendered screenshot of the placeholder pages or the Git panel; the five remaining placeholders are unbacked sections (DESK-01) |
| Mobile accessibility labels | **Verified (unit)** | `mobile/src/a11y/labels.ts` + `mobile/src/a11y/labels.test.ts`: accessible names, known role set, duplicate-label detection, live regions for `status`, **48 dp** minimum touch target (`DEFAULT_MIN_TARGET = 48`, `labels.ts:83-87`); approval-sheet actions declare `min-height: 3rem` (48px) on `.approval-sheet__button` in `mobile/src/approvals/sheet.ts:277-280` and are asserted by `mobile/src/approvals/sheet-states.test.ts` (10 tests, "declared action target meets both iOS 44pt and Android 48dp", S10 `46ae4cd0`) | No device / TalkBack / Switch Access pass recorded here; the 48dp target is a declared CSS assertion, not a device measurement |
| axe sweep | **Verified for explicitly swept states (component fixtures + Chromium)** | S15 `a18c50d1`: `desktop/src/features/__tests__/a11y-axe.test.tsx` + `desktop/evidence/a11y/axe-report.json` (SettingsDialog + CommandPalette, 0 violations, `color-contrast` disabled). Real-browser Desktop: `desktop/scripts/a11y-browser-sweep.mjs` + `desktop/evidence/a11y/axe-browser-report.json` (axe-core 4.14.1, Chromium 154.0.8037.57, 11 states × 320/768/1440 = 33 runs). S21 (`d44811c5`, `ecf55c6a`, `f2e9682e`) fixed the 76 original ARIA violation nodes. C1.16 (#492, `fa6d239d`) fixed the workspace ARIA labelling (not `aria-controls`) and made semantic incomplete nodes fail the sweep. Read from the committed artifact: **0 violation nodes, 917 passes, 197 incomplete, 1162 inapplicable, 0 semantic-incomplete nodes, 0 page errors and 0 horizontal overflow**. Lab console (#490, `3c95da7d`): `scripts/capture-lab-console-screens.mjs` requires axe and commits `docs/lab/evidence/lab-console-a11y-{320,768,1440}.json` | Desktop covers its web shell plus fixture runtime, not native Tauri, a live backend, every state or overall conformance. Keep all 197 incomplete color-contrast candidates unverified. Their reasons include overlapping or obscured backgrounds, not just gradients, and they are not passes. Lab excludes white-background contrast only where validated, and its disabled axe rules require separate target measurement; see `docs/lab/OPERATIONS-CONSOLE.md` |
| macOS / Windows HIG review | **Checklist exists, review missing** | `docs/experience/HIG-CHECKLIST.md` (S9 `57061d9e`): per-platform convention inventory with verified/claimed/missing statuses and an explicit "what is not proven" column; it states no macOS or Windows machine was available and no HIG review was performed; `docs/release/desktop-native-e2e.md` records native smoke on Linux only | The checklist is an evidence map, not a HIG verdict; no Windows native runner; no macOS review |
| Width matrix | **Verified (jsdom)** | `desktop/src/qa/widthMatrix.test.tsx`; `desktop/evidence/width-matrix/README.md` (15/15 across 320/768/1440 per `INDUSTRY-STANDARDS.md`) | Layout assertions, not visual or focus-order checks |
| 320 px Settings rail squeeze | **Fixed (S7 `fadd4be2`)** | `SettingsDialog.module.css:398-450` (`@media (max-width: 560px)`: single-column body, rail becomes a horizontal scrollable strip above content, rail stays in DOM/focus order, header wraps); `SettingsDialog.test.tsx:644-660` asserts the narrow CSS rules (no `display: none` on `.rail`) | CSS text assertion only, not a rendered layout check; screenshots in `docs/desktop/VISUAL-EVIDENCE.md` and `SCREENS-AND-FLOWS.md` §"Resolved" predate the fix; no new width-matrix case |
| Inspector tab overflow | **Fixed (S7 `5d4d6400`)** | `Inspector.module.css:12-73`; `Inspector.tsx:223-235`; `docs/experience/SCREENS-AND-FLOWS.md` §"Resolved" item 7 | No unit test for `scrollIntoView`; no fresh rendered capture — `desktop/evidence/responsive-matrix/INDEX.md` predates the fix |
| TUI/CLI journey tests | **Partial (TUI journey added S13 `864066bc`)** | `src/tui/__tests__/journey.test.tsx` (S13 `864066bc`): journey-level companion to `help-overlay.test.tsx`; mounts the real `HelpOverlay` and `useTranscriptScroll` under Ink, sends keystrokes through a fake TTY stdin (`PassThrough` with `isTTY`/`setRawMode`) and asserts rendered frames for help overlay open → filter → close → transcript navigation. Remaining frame/registry evidence under `docs/validation/evidence/cli/` (e.g. `cli-05-approval-frames.json`, `cli-09-slash-registry.json`) | No CLI journey test, and no TUI first-run / approval / receipt-verify journey equivalent to `desktop/src/e2e/desktopJourneys.test.tsx`; the journey suite was not executed in this lane |
| TUI Help overlay shortcut list | **Fixed (S7 `291ae7cb`)** | `src/tui/ink/components/HelpOverlay.tsx:36-58` (`KEYBOARD_SHORTCUTS`, 21 entries covering `Enter`, `Ctrl+C/M/H/U/Y/T/E`, `?`, `Alt+M`, `Alt+↑/↓`, history, `Tab`/`Shift+Tab`, `PgUp`/`PgDn`, `End`/`Ctrl+End`, `Esc`, `i`, approval and failover keys, picker keys); `src/tui/__tests__/help-overlay.test.tsx:79-124` (renders every entry, covers wired keys, no duplicates) | Test asserts a hard-coded list of wired keys against `KEYBOARD_SHORTCUTS`; it does not parse the handlers, so a new key still needs a manual list update |
| Desktop 24×24 CSS px target size | **Verified for the committed first-run/provider-recovery, shell and Inspector/Settings fixtures (#486, `e68de3af`)** | In addition to the S7 `6e623dfd` minimum-size token, `docs/evidence/keyboard/round4/report.json` records 296 measured contexts: 279 direct 24 CSS px passes, 17 documented spacing exceptions and 0 target-size failures. `desktop/scripts/round4-keyboard-evidence.mjs` implements the checks | The browser audit is not every Desktop control: equivalent/inline targets, hidden and unvisited states, AT announcements and native packaged layouts still require their own review. See P0-1 |

---

## 4. Gaps and next steps

Status legend: **Open** = not addressed on main; **Partially fixed** = part of the gap closed in an earlier wave, remainder still open; **Fixed** = closed on main with evidence (S5 `3da898ab`, S6 `cf375388`, S7 commits `6e623dfd`, `fadd4be2`, `5d4d6400`, `1ed57125`, `27686fa7`, `291ae7cb`, `1613dbe8`, S9 `d5d547b7`/`cc5e59ba`/`57061d9e`, S10 `8d47e344`/`46ae4cd0`, S11 `bdea9998`, S13 `864066bc`, S14 `fbde433f`, S15 `a18c50d1`, S17-3 `ff545018`, S18-2 `27fbbcef`, S18-3 `19029d39`).

### P0 — release-blocking accessibility evidence

| # | Status | Gap | Files | Next step |
|---|---|---|---|---|
| P0-1 | **Partially fixed** (initial first-run keyboard evidence #486; five-fixture round-4 audit #499) | Keyboard/focus/target-size evidence now covers five explicit fixtures, not every Desktop surface: first-run, provider-recovery Settings, an ordinary shell with collapsed/expanded project, and Inspector tabs/Settings | `docs/desktop/KEYBOARD-EVIDENCE.md` + `docs/evidence/keyboard/round4/report.json`: Chromium 154.0.8037.57, 121 assertions, 789 matched focus events, 8 screenshots and 296 measured target contexts (279 direct 24 CSS px passes + 17 documented spacing exceptions, 0 target failures). This is the explicit per-scope protocol in desktop `AGENTS.md`, not a claim that hidden or unvisited controls were measured | Keep the committed real-focus harness in regression rotation; retain manual review for dark themes, equivalent/inline targets, AT announcements and packaged/runtime review without broadening this fixture result |
| P0-2 | **Partially fixed** (S15 component fixtures; S20/S21 and C1.16 Desktop Chromium; #490 lab Chromium) | The current Desktop artifact has 0 violation nodes and 0 semantic-incomplete nodes across 33 runs; all 197 incomplete color-contrast candidates remain open for manual review. The lab console now requires axe and retains its raw per-width evidence | Desktop: C1.16 (#492, `fa6d239d`) fixes the workspace ARIA labelling and fails on non-contrast incomplete findings; `scripts/__tests__/a11y-semantic-incomplete.test.mjs` preserves that boundary. Lab: #490 (`3c95da7d`) makes `scripts/capture-lab-console-screens.mjs` fail closed on missing axe and commits the three viewport artifacts | Keep color-contrast incompletes separate from verified passes; retain manual dark-theme, native/packaged, AT and target-size review rather than treating these scoped passes as conformance certification |
| P0-3 | **Partially fixed** (S9 `57061d9e`) | No macOS / Windows platform-convention (HIG) review; Windows native smoke unsupported | `docs/experience/HIG-CHECKLIST.md` (evidence map; states no HIG review was performed); `docs/release/desktop-native-e2e.md`, `desktop/src-tauri/tauri.macos.conf.json`, `tauri.windows.conf.json` | Run the checklist on real macOS and Windows hosts and record findings; add a Windows native runner job |
| P0-4 | **Fixed** (S7 `1613dbe8`) | `docs/experience/INDUSTRY-STANDARDS.md` contradicted `ci-heavy.yml` on the contrast gate (said not in CI; it is at `ci-heavy.yml:90`) | `docs/experience/INDUSTRY-STANDARDS.md` (contrast row now says wired into CI; old "not in CI" gap row replaced with "Resolved") | None — reconciled in S7 |

### P1 — keyboard and ARIA correctness

| # | Status | Gap | Files | Next step |
|---|---|---|---|---|
| P1-1 | **Fixed** (S5 `3da898ab`) | `Ctrl+K` had two listeners (sidebar + shell dispatcher); precedence depended on registration order; `isCommandPaletteShortcut` is test-only | Evidence: `useCommandKeybindings.ts:21-23, 55-75` (single owner), `DesktopSidebar.tsx:240-269` (palette chord removed, only `action.new-thread` remains), tests `useCommandKeybindings.test.tsx` ("owns Ctrl+K…", "does not toggle the palette for Ctrl+K typed into the Sessions search field") and `DesktopSidebar.test.tsx:121-181` | None — keep the tests as the regression guard; `isCommandPaletteShortcut` still exists only for tests |
| P1-2 | **Fixed** (S5 `3da898ab`; S6 `cf375388`; S13 `4a60c08a`) | Composer slash-command menu had no keyboard navigation, `aria-selected={false}` on every option and no `aria-activedescendant` | Evidence: `Composer.tsx:411-432, 466-524, 632-655` (`↑`/`↓`/`Enter`/`Tab`/`Escape`/`Shift+Tab`, active index, `aria-controls`, `aria-activedescendant`, per-option `aria-selected`); `Composer.test.tsx:144-256`; active CSS highlight `Composer.module.css:278-279` (`.commandMenu button[aria-selected="true"]`, committed in S6 `cf375388`); S13 `4a60c08a` closes the menu on arguments and runs fully typed commands | None - keep the existing tests as the regression guard |
| P1-3 | **Fixed** (S5 `3da898ab` Inspector; S9 `cc5e59ba` sidebar; S14 `fbde433f` palette rows; S17-3 `ff545018` remaining bound triggers) | `aria-keyshortcuts` missing on menu triggers | Fixed: 13 production attribute sites across 8 files — `DesktopSidebar.tsx:314, 486, 497, 511, 520` (New thread, Command palette, Settings, open-project button + empty-state button; remap reflected), `DesktopSidebar.test.tsx:171-204`; `Inspector.tsx:287, 316`, `InspectorKeyboard.test.tsx:193-200`; `CommandPalette.tsx:335` on bound, enabled rows (omitted when unbound or disabled), `CommandPalette.test.tsx:187-223`; `TranscriptModePicker.tsx:81`, `TranscriptModePicker.test.tsx:65-104`; `OnboardingLaunchpad.tsx:50`, `OnboardingLaunchpad.test.tsx:51-90`; `PaneControls.tsx:67` and `TabStrip.tsx:104`, `ShellChrome.test.tsx:177-212, 322-361`; `ThreadHeader.tsx:189`, `ThreadHeader.test.tsx:80-105`. Remaining unbound controls (Sessions search button, unbound/disabled palette rows, editor-scoped inline chat chord) have no global binding and deliberately carry no attribute | None — add an attribute only when a new global binding gets a visible trigger; screen-reader verification stays under P0-1/P0-2 |
| P1-4 | **Fixed** (S5 `3da898ab` roving; S7 `5d4d6400` overflow) | Inspector tab strip had no arrow-key roving tabindex (ARIA tabs pattern), and five tabs overflowed at every width | Evidence: `Inspector.tsx:202-218, 284-327` (roving `tabIndex`, `←`/`→`/`Home`/`End`, `aria-controls`/`tabpanel`/`aria-labelledby`), tests `InspectorKeyboard.test.tsx` ("uses a roving tabindex…", "moves selection and focus with ArrowLeft, ArrowRight, Home and End", "keeps click selection working…"); S7 `5d4d6400` makes `.tabs` a horizontal scroller with thin scrollbar and edge fade (`Inspector.module.css:12-73`) and scrolls the active tab into view on every change (`Inspector.tsx:223-235`) | None required; optional follow-ups: add a jsdom assertion for the `scrollIntoView` reveal and refresh the responsive-matrix screenshots |
| P1-5 | **Fixed** (S7 `fadd4be2`) | 320 px Settings rail (200 px) squeezed content | `SettingsDialog.module.css:398-450` (`@media (max-width: 560px)`: body stacks to one column, rail becomes a horizontal scrollable strip above content instead of being hidden); `SettingsDialog.test.tsx:644-660` asserts the narrow rules | None required; optional: add a width-matrix case and refresh the 320 px screenshot (CSS assertions only today, no rendered capture after the fix) |
| P1-6 | **Fixed** (S9 `d5d547b7`) | LSP symbol picker source tabs (`role="tab"`) had no arrow-key roving; LSP overlay list lacked `Home`/`End` on the inline handler | `LspSymbolPicker.tsx:154-190` (tabs: ArrowLeft/Right/Home/End with roving `tabIndex`; listbox: ArrowUp/Down/Home/End + `aria-activedescendant`), `:242-266` (tablist/tabs), `:299-313` (listbox/options); tests `LspOverlay.test.tsx:240, 310` | None required; suite not executed in this lane (laptop policy) |
| P1-7 | **Fixed** (S7 `6e623dfd`) | No desktop 24×24 CSS px target-size rule (WCAG 2.2 §2.5.8) | `desktop/src/styles/tokens.css:119, 122-125` (`--target-size-min: 24px`; `:where(button:has(> svg))` min-width/min-height) | Scoped to icon-only buttons with a direct SVG child; no automated target-size test or real-browser audit; token not yet emitted from `design/tokens.json` — move it into the token source and add a computed-style audit in P0-1 |
| P1-8 | **Fixed** (S7 `1ed57125`; key cleanup `27686fa7`) | `TranscriptModePicker` tooltip/label hardcoded `Ctrl+O` even though `view.transcript-cycle` is remappable (default `Ctrl+O`) | `desktop/src/features/execution/TranscriptModePicker.tsx:14-70` (effective chord via `effectiveKeybinding` + `useSyncExternalStore`, appended to the label in `title`); `TranscriptModePicker.test.tsx:60-112` (default, remapped, live remap, macOS glyphs, translated label, mode change); `desktop/src/app/i18n.zh-CN.ts:1051` label has no chord and the unused `composer.transcript.title` key was removed in `27686fa7` | None — hint is tooltip-only and covered by unit tests |

### P2 — documentation and polish

| # | Status | Gap | Files | Next step |
|---|---|---|---|---|
| P2-1 | **Fixed** (S7 `291ae7cb`) | TUI Help overlay `KEYBOARD_SHORTCUTS` was stale: omitted `Ctrl+Y`, `Ctrl+T`, `Alt+↑/↓`, `PageUp`/`PageDown`, `End`/`Ctrl+End`, `Alt+M`, `Ctrl+U`, the model-switch prompt keys and picker keys | `src/tui/ink/components/HelpOverlay.tsx:36-58`; `src/tui/__tests__/help-overlay.test.tsx:79-124` | None required; the test checks a hard-coded wired-key list, so adding a new handler still means updating that list |
| P2-2 | **Open** | Command-palette footer strings (`↑↓ navigate`, `↵ select`, `esc close`) and LSP "Symbol source" label are hard-coded English | `CommandPalette.tsx:439-443`, `LspSymbolPicker.tsx:197` | Move into the i18n catalogs (`desktop/src/app/i18n.*.ts`) |
| P2-3 | **Fixed** (S20-3 `8fc2687e`) | No user-facing Desktop shortcut cheat-sheet surface; discoverability relied on sidebar hints and palette rows | Evidence: `desktop/src/features/navigation/KeyboardShortcutsDialog.tsx` (read-only cheat sheet rendered from `resolvedKeybindings()`, so a remap shows immediately), opened by `Ctrl/Cmd+/` (`keybindings.ts:59-66`; `App.tsx:603-604`, rendered at `App.tsx:1261-1262`) and listed in the palette (`commands.ts:342-346`); `KeyboardShortcutsDialog.test.tsx:80, 100, 112, 126, 142, 161, 170` (7 tests) | None — jsdom only; no packaged screenshot of the dialog |
| P2-4 | **Partially fixed** (S13 `864066bc`) | No CLI journey tests, and no TUI journeys for first-run, approval or receipt verify | `src/tui/__tests__/journey.test.tsx` (help overlay open → filter → close → transcript navigation, real Ink TUI under a fake TTY); `src/cli/__tests__/`, `desktop/src/e2e/desktopJourneys.test.tsx` as model | Add mirrored first-run, approval and receipt-verify journeys for the TUI and CLI |

### C1.16 first-run integration

#485 (`c59795bd`) and #486 (`e68de3af`) refine first-run provider and pending
control behavior before the later browser-target audit above. Provider
readiness follows the user's `provider/list` result, including the Session's
selected no-key endpoint; it does not treat the built-in Ollama template as
connected. Refresh after configuration changes is in
`desktop/src/features/onboarding/useProviderConnections.ts`, with the
readiness policy in `providerReadiness.ts`. App, connection-catalog and
first-run component tests cover these cases under DOM fixtures. The
Chromium first-run focus evidence is the real production-web fixture
specified by `docs/desktop/KEYBOARD-EVIDENCE.md`, not a packaged Tauri or
live-provider readiness test.

The QA description and explicit journey registration are reconciled in
`docs/release/desktop-onboarding-updates-qa.md`: **28 named DOM scenarios
plus the registration guard**. All 29 passed in this follow-up's focused run;
those jsdom tests are not browser or packaged-provider evidence.

### C1.16 verification notes

- `useProviderConnections.ts` gates the first `provider/list` until settings
  hydration, refreshes on its readiness key, rejects stale responses and keeps
  the last usable catalog on failure. It does not hide an unreachable native
  sidecar. Its tests cover initial gating, refresh and retained prior state.
- `providerReadiness.ts` gates the first-run checklist on resolved provider
  availability, not nonempty text in a key input. `App.tsx` and
  `features/execution/ModelPicker.tsx` use the current Session connection.
- `ConnectionSettings.tsx` uses `useConnectionCatalog` and the public
  `provider/upsert` path. `connectionDraft.ts` builds the connection payload
  with explicit credential operations, including key clearing;
  `ConnectionVerification` turns connection failures into an actionable
  message. A stored key alone does not establish provider or broker reachability.
- `app/workspace/turns.ts` sends `useCurrentSelection: true` and its test pins
  that flag. The App, ModelPicker, checklist and hook suites cover the
  connected behavior. No production provider protocol changed here.
- `desktop/src/e2e/desktopJourneys.test.tsx` has 28 named scenarios plus its
  independent ≥20-unique-name guard. All 29 passed in this follow-up's focused
  run. The original total of 27 named scenarios was stale. Fake backends mean
  a live provider,
  first-run broker chain, production WebSocket handoff and packaged recovery
  still require their own evidence. Broker and startup omissions remain open.
- The Chromium focus/target evidence has five fixtures: first-run,
  provider-recovery Settings, ordinary collapsed/expanded shell,
  Inspector/Settings, and the `session-overflow` benchmark. Its 296 target
  measurements are 279 direct ≥24 CSS px passes and 17 documented spacing
  exceptions. These #499 results do not cover every hidden state or prove
  screen-reader, native-package or overall WCAG conformance.
- Native follow-up #532 (`fe5cb054`) added bounded startup recovery, scoped
  dead-lock cleanup and keyboard skip navigation to `main-workspace`. These
  are source-level behaviors separate from the older fixture's provenance.
  macOS/Windows HIG review remains open.

---

## 5. Verification performed for this page

Run from the repository root in the `dirgha-desktop-show` worktree on 2026-12-21
(light, read-only commands only; no test suite was executed). Rows were first
read at `fac85270`; the doc gates, the `aria-keyshortcuts` grep and the S15
palette check were re-run at `a8a53f88` after the S14/S15 updates, at
`ab485d4b` after the S17-S18 updates, and at `8fc2687e` after the S20/S21
updates.

| Check | Command | Result |
|---|---|---|
| Docs truth gate | `node scripts/docs-truth.mjs` | `218 files, 0 unsupported claim(s), 29 allowlisted` (exit 0) |
| Doc paths | `node scripts/check-doc-paths.mjs` | `30 file(s) scanned, 778 path(s) checked, 0 missing, 58 imprecise, 6 exempt (build-output/planned/historical)` (exit 0) - covers every backticked repo-relative path on this page |
| Public docs | `node scripts/check-public-docs.mjs` | `217 files, 0 finding(s), 0 allowlisted, 2 exempt` (exit 0) |
| Evidence index | `node scripts/evidence-index.mjs --check` | `docs/EVIDENCE-INDEX.md is current (126 orphans)` (exit 0; budget 126, 954 test files scanned). Regenerated once in this lane after a concurrent commit added a test file; `maxOrphans` was not changed. |
| Slash command count | `Select-String -Path src/cli/slash/manifest.ts -Pattern '^\s{4}name: "'` | `46` entries, `8` with aliases |
| Desktop test files | `git ls-files desktop/src` filtered to `*.test.ts(x)`; `git grep -l` for key/ARIA queries | `288` files; `30` contain `keyDown`/`KeyboardEvent`; `44` reference `aria-*`; `107` query by role |
| `aria-keyshortcuts` | `git grep -n aria-keyshortcuts -- desktop/src` | `13` production attribute sites across 8 files: `DesktopSidebar.tsx:314, 486, 497, 511, 520`, `Inspector.tsx:287, 316`, `CommandPalette.tsx:335`, `TranscriptModePicker.tsx:81`, `OnboardingLaunchpad.tsx:50`, `PaneControls.tsx:67`, `TabStrip.tsx:104`, `ThreadHeader.tsx:189`; the rest are test assertions and doc comments |
| S15 palette initial active option | read `CommandPalette.tsx:154-183` and `CommandPalette.test.tsx` | `a18c50d1` leaves `selectedValue` empty on open so cmdk selects the first available option, and keeps the active option on filter; tests at `CommandPalette.test.tsx:236-279`; not executed in this lane (laptop policy) |
| S17-3 bound triggers | read `ff545018` diff and `git grep` at `ab485d4b` | added `aria-keyshortcuts` to `TranscriptModePicker.tsx:81`, `OnboardingLaunchpad.tsx:50`, `PaneControls.tsx:67`, `TabStrip.tsx:104`, `ThreadHeader.tsx:189` and both `DesktopSidebar.tsx:511, 520` open-project buttons; each computes the attribute from `effectiveChord` + `parseChord` and returns `undefined` when unbound; tests in `TranscriptModePicker.test.tsx`, `OnboardingLaunchpad.test.tsx`, `ShellChrome.test.tsx`, `ThreadHeader.test.tsx`, `DesktopSidebar.test.tsx`; not executed in this lane |
| S18-2 palette sync-throw | read `27fbbcef` diff and `CommandPalette.tsx:187-228` | providers invoked inside `Promise.resolve().then(...)`; blank queries return before calling providers; tests `CommandPalette.test.tsx:524-584` and `paletteProviders.test.ts:173`; not executed in this lane |
| S18-3 review focus retention | read `19029d39` diff and `HunkReview.tsx:123-136` | `chooseView` captures `data-hunk-key` before the split/unified rebuild and sets `pendingFocus`; tests `ChangesPanel.test.tsx:592, 607` and `HunkReview.test.tsx:173-232`; not executed in this lane |
| S18-4/S18-5 naming + placeholders | read `bc0fe1b1` diff and `UnavailableSection.tsx:46-64`, `settingsSections.tsx:156-205` | five placeholders share the `Not available yet` / `Missing` / `Where to find it today` shape with no controls; Identity & access is `available`; `Dirgha <Module>` naming in Savvy/Computer Use/Guard surfaces; tests `SettingsDialog.test.tsx:259, 486, 507`, `SavvySettings.test.tsx`, `ComputerUsePanel.test.tsx`; not executed in this lane |
| S20-3 shortcuts cheat sheet | read `8fc2687e` diff, `keybindings.ts:42-107`, `App.tsx:599-613, 1261-1262`, `KeyboardShortcutsDialog.tsx` | 8th registry command (`Mod+/`); dialog renders `resolvedKeybindings()` so remaps apply; 7 tests at `KeyboardShortcutsDialog.test.tsx:80, 100, 112, 126, 142, 161, 170`; not executed in this lane |
| S20-4 Settings Git & PRs | read `8fc2687e` diff, `settingsSections.tsx:118-149, 239-251` | `GitPrsSection` renders the Inspector's `GitPanel` for the active Session and an honest no-Session note otherwise; availability override marks it backed in the dialog while `settingsSectionMeta.ts:115-121` stays conservative for the palette; tests `SettingsDialog.test.tsx:424, 453` |
| S21-1 splitter ARIA | read `d44811c5` diff and `ConversationSplitter.tsx:187-204` | `role="separator"` with `aria-orientation`, `aria-valuemin/max/now/text`; tests `ConversationSplitter.test.tsx:152, 170, 183` |
| S21-2 tablist structure | read `ecf55c6a` diff and `TabStrip.tsx:62-109` | `role="tablist"` on the tabs-only container, new-tab `+` button outside it; test `ShellChrome.test.tsx:178` |
| S21-3 axe fixes + re-sweep (historical capture) | read `f2e9682e` diff and `desktop/evidence/a11y/axe-browser-report.json` | all 50 `label-content-name-mismatch` nodes fixed in that fixture; historical capture: 33 runs, 0 violation nodes, 913 passes, 203 incomplete, 0 page errors, 0 horizontal overflow. The current artifact and its C1.16 fixes are recorded separately below; this row is not a fresh claim on the current branch |
| C1.16 integrated axe and first-run follow-up | read #490, #492 and the current source/evidence after merging the original fixes | #492 fixes the workspace's non-current `aria-controls` target and workspace ARIA labelling, and makes non-contrast incomplete nodes fail the sweep. Current committed Chromium artifact: 33 runs, 0 violation nodes, 917 passes, 197 incomplete (143 gradient, 48 overlap/obscuring, six background-image color-contrast candidates), 1162 inapplicable and 0 semantic-incomplete findings; current counts alone cannot verify old S15 jsdom incompletes. #490 requires lab axe and fails closed on a missing dependency; raw lab evidence lives in `docs/lab/evidence/`. First-run DOM tests register 29 cases: 28 named scenarios and the registration guard, all passing in this follow-up's focused run. These are jsdom results, not a fresh browser capture. The five real-keyboard fixtures include `session-overflow`, with 296 measured target contexts. These captured artifacts are not fresh browser execution on this documentation-only branch |
| §1.3 table size | counted data rows between "### 1.3" and "**Approval card.**" | `48` rows |
| LSP roving evidence | read `LspSymbolPicker.tsx` and `LspOverlay.test.tsx` | `role="tablist"`/`role="tab"` with `tabIndex={0|-1}` at `:242-266`; `role="listbox"` + `aria-activedescendant` at `:299-313`; tests at `LspOverlay.test.tsx:240` and `:310` |
| S9/S10/S11/S13 commits present | `git log --oneline -20` at `fac85270`; S17/S18 at `ab485d4b` | `d5d547b7`, `cc5e59ba`, `8d47e344`, `46ae4cd0`, `57061d9e`, `bdea9998`, `864066bc`, `2c6a2109`, `ff545018`, `27fbbcef`, `19029d39`, `bc0fe1b1`, `b2d55fbc` all in history |
| axe references | `git ls-files` filtered for `axe` | `docs/experience/A11Y-AXE-PLAN.md`; committed `desktop/evidence/a11y/axe-report.json` (jsdom, S15) and `desktop/evidence/a11y/axe-browser-report.json` (real browser, S20); `desktop/scripts/a11y-browser-sweep.mjs` + `desktop/scripts/a11y-browser-sweep.README.md`; no committed `*axe*.html` artifact |
| HelpOverlay test presence | `Test-Path src/tui/__tests__/help-overlay.test.tsx`; `Select-String` for `it(` | file exists; 3 tests (`renders every KEYBOARD_SHORTCUTS entry`, `covers the keys wired in the TUI input handlers`, `has no duplicate entries`); not executed in this lane (laptop policy) |
| TUI journey test | `Get-Content src/tui/__tests__/journey.test.tsx -TotalCount 20` | exists (S13 `864066bc`): real `HelpOverlay` + `useTranscriptScroll` under Ink with a fake TTY; not executed in this lane |
