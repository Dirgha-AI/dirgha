# Keyboard and accessibility reference

This page is the grounded map of every keyboard shortcut and every
accessibility guarantee that exists in the product today, plus an honest list
of what is **not** yet covered. Every shortcut below was read from source on
2026-12-21; nothing here is aspirational. If a key is only exercised by a test
or only described in a doc, the row says so.

Related documents: [`docs/experience/SCREENS-AND-FLOWS.md`](SCREENS-AND-FLOWS.md),
[`docs/experience/INDUSTRY-STANDARDS.md`](INDUSTRY-STANDARDS.md),
[`docs/CLI-A11Y-THEMES.md`](../CLI-A11Y-THEMES.md),
[`docs/DESIGN.md`](../DESIGN.md).

## Summary counts (from source)

| Surface | Count | Where |
|---|---|---|
| Desktop — global, user-remappable shell chords | **7** | `KEYBINDING_COMMANDS` in `desktop/src/app/settings/keybindings.ts:42-99` |
| Desktop — editor-scoped, user-remappable chord | **1** (default `Mod+K`) | `DEFAULT_INLINE_CHAT_KEYBINDING` in `desktop/src/features/workbench/inlineChat/keybinding.ts:22-27` |
| Desktop — fixed surface-local key behaviours | **45 rows** across 24 source files, incl. one documented no-keyboard gap (table in §1.3) | listed per component below |
| Desktop — `aria-keyshortcuts` attributes | **0** | `grep` over `desktop/src` returns no match |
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
`desktop/src/app/settings/keybindings.ts:42-99`. The dispatcher is
`useCommandKeybindings` (`desktop/src/app/useCommandKeybindings.ts:52-72`),
wired in `desktop/src/App.tsx:589-601`. It ignores repeats, IME composition,
events already `defaultPrevented`, and keydowns whose target is a text field
(`INPUT` text-like, `TEXTAREA`, `SELECT`, `contentEditable`).

| Shortcut (Linux/Windows) | Shortcut (macOS) | Action | Source |
|---|---|---|---|
| `Ctrl+K` | `⌘K` | Open command palette (also focuses / reveals the Sessions search — see note) | `keybindings.ts:43-50`; `App.tsx:590-591`; `DesktopSidebar.tsx:224-252` |
| `Ctrl+,` | `⌘,` | Open Settings (when already open, re-focuses the Settings search field) | `keybindings.ts:51-58`; `App.tsx:592`; `settingsKeyboard.ts:15-22`; `SettingsDialog.tsx:280-287` |
| `Ctrl+N` | `⌘N` | New Session | `keybindings.ts:59-66`; `DesktopSidebar.tsx:241-248` |
| `Ctrl+Shift+O` | `⇧⌘O` | Open project folder | `keybindings.ts:67-74`; `App.tsx:594-596` |
| `Ctrl+B` | `⌘B` | Toggle navigation pane | `keybindings.ts:75-82`; `App.tsx:597` |
| `Ctrl+Shift+B` | `⇧⌘B` | Toggle review panel (inspector) | `keybindings.ts:83-90`; `App.tsx:598-600` |
| `Ctrl+O` | `Ctrl+O` (literal default) | Cycle transcript detail: Normal → Verbose → Summary | `keybindings.ts:91-98`; `desktop/src/features/thread/transcriptMode.ts:50-69` |

**Note on `Ctrl+K` / `⌘K`.** Two listeners match the same chord:

1. `DesktopSidebar` (`DesktopSidebar.tsx:224-252`) calls `preventDefault()`,
   then focuses the Sessions search field (or opens the drawer on a narrow
   window and focuses it once open). The search input advertises `{modKey()}K`
   (`DesktopSidebar.tsx:319`).
2. The shell dispatcher toggles the command palette (`App.tsx:590-591`) unless
   the event was already `defaultPrevented`.

Which one runs first depends on window listener registration order (the
sidebar effect re-registers when its callback props change). On the Sessions
destination `Ctrl+K` therefore focuses Sessions search; over Settings it opens
the palette (`desktop/src/App.test.tsx:2796-2828`). `isCommandPaletteShortcut`
in `CommandPalette.tsx:54-62` is a pure predicate used **only by tests**
(`CommandPalette.test.tsx:148-161`), not by the production dispatcher. See
Gaps P1-1.

**Remapping rules** (`keybindings.ts:120-151, 200-266`; `chords` UI in
`desktop/src/features/settings/sections/KeybindingsSection.tsx`):

- Overrides live in the `keybindings.map` setting; invalid, OS-reserved,
  modifier-less (except `F1`–`F12`), or duplicate chords are refused with a
  message and fall back to the default.
- Capture mode owns the keyboard (`KeybindingsSection.tsx:94-137`):
  `Escape` cancels capture, bare modifier keys are ignored, the next chord is
  validated in one step.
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
| `↑` / `↓` | Move selection in the command palette list (cmdk) | `CommandPalette.tsx:265-293, 413-417` |
| `Enter` | Run the highlighted palette command / open file / switch Session | `CommandPalette.tsx:246-252, 328-331, 355-358` |
| `Escape` | Close the palette (via the Dialog layer) | `CommandPalette.tsx:266-272`; `CommandPalette.test.tsx:262` |
| `/` | Focus the Settings search field when Settings is open and focus is not already in an editable control | `desktop/src/features/settings/settingsKeyboard.ts:24-54`; `SettingsDialog.tsx:288-293` |
| `↓` / `↑` in Settings search | Move through results (wraps) | `SettingsDialog.tsx:298-312` |
| `Enter` in Settings search | Open the active result | `SettingsDialog.tsx:313-318` |
| `Escape` in Settings search | Clear the query and stay in Settings (stops propagation) | `SettingsDialog.tsx:319-325` |
| `Escape` in Sessions search | Clear the query and blur the field | `desktop/src/features/navigation/DesktopSidebar.tsx:310-315` |

The Settings search input is an ARIA combobox with `aria-expanded`,
`aria-controls`, `aria-activedescendant` and a `role="listbox"` result list
(`SettingsDialog.tsx:390-403, 446-453`). The command palette uses cmdk's
listbox semantics inside the shared `Dialog` (`role="dialog"`,
`aria-modal`, labelled; `CommandPalette.tsx:265-292`).

### 1.3 Surface-local keys (fixed, not remappable)

| Surface | Key | Action | Source |
|---|---|---|---|
| Composer | `Enter` | Send; while a Turn runs, steer or queue according to the busy-Enter preference | `desktop/src/features/execution/Composer.tsx:430-445` |
| Composer | `Ctrl/Cmd+Enter` | While busy, perform the other verb (queue ↔ steer) | `Composer.tsx:436-444` |
| Composer | `Shift+Enter` | Insert a newline (textarea default; Enter handler excludes Shift) | `Composer.tsx:431-434` |
| Composer | `↑` | Browse older prompt history when the prompt is empty or already browsing | `Composer.tsx:447-455` |
| Composer | `↓` | Browse newer prompt history while browsing | `Composer.tsx:456-464` |
| Composer | `Escape` | Cancel active dictation | `Composer.tsx:425-429` |
| Composer slash menu | — | **No keyboard selection.** Rendered as `role="listbox"` with `role="option" aria-selected={false}` buttons; only `onClick` selects (see Gaps P1-2) | `Composer.tsx:537-562` |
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
| Inspector tab strip | — | `role="tab"` buttons with `aria-selected`; **no arrow-key roving or `tabIndex` management** | `desktop/src/features/inspector/Inspector.tsx:220-233` (see Gaps P1-4) |
| LSP symbol picker | `↓` / `↑` / `Home` / `End` / `Enter` / `Escape` | Move, jump to first/last, select, close | `desktop/src/features/lsp/LspSymbolPicker.tsx:131-162, 254-277` |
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

**Approval card.** The desktop approval card has no shortcut handler of its
own; it is a labelled region (`aria-label="Approval required"`) with native
buttons, so `Tab` / `Enter` / `Space` work through the browser, and the
outcome is announced in a `role="status" aria-live="polite" aria-atomic="true"`
region (`desktop/src/features/execution/ApprovalCard.tsx:122, 149-173`). It is
not a modal and does not steal focus.

**Shortcut hints.** Shortcuts are shown as `<kbd>` text in the sidebar
(`{modKey()}N`, `{modKey()}K`), the palette rows (`command.keybinding`), the
composer hint (`↵ queue · {{modKey}}↵ steer`), and the inline-chat header.
No element in `desktop/src` uses `aria-keyshortcuts` (0 matches), so screen
readers do not get shortcut associations programmatically.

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

The Help overlay's own shortcut list (`HelpOverlay.tsx:30-39`) covers
`Ctrl+C ×2`, `Ctrl+M`, `Ctrl+H`, `?`, `Tab` (@file), `Ctrl+E`, `Esc`, `i`. It
does **not** list `Ctrl+Y`, `Ctrl+T`, `Alt+↑/↓`, `End`/`Ctrl+End`, `Alt+M`,
`Ctrl+U` or the picker keys — see Gaps P2-1.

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

## 3. Accessibility evidence audit (what exists in-repo today)

| Area | Status | Evidence in repo | Honest limit |
|---|---|---|---|
| Token contrast gate | **Verified, in CI** | `scripts/design-conformance.mjs` (`contrastChecks` at `:172-239`); 7 semantic palettes (`light, dark, paper, midnight, sand, sand-dark, contrast`) × **518 contrast pairs**, 0 failures, re-computed from `design/tokens.json` on 2026-12-21; CLI `mono-dark`/`mono-light` included; runs in `.github/workflows/ci.yml:89-90` (`node scripts/design-conformance.mjs --check`) | Covers semantic palettes + CLI mono themes only, not web console or mobile palettes. `docs/experience/INDUSTRY-STANDARDS.md` lines 61/97 still say the gate is not in CI — that statement is stale as of `ci.yml:90`. |
| CLI a11y themes | **Verified** | `src/tui/__tests__/a11y-themes.test.ts`; `docs/CLI-A11Y-THEMES.md` | Contrast/plain-output assertions, not a screen-reader run |
| Desktop keyboard/keybinding unit tests | **Verified** | 280 test files under `desktop/src`; **26** contain `keyDown`/`KeyboardEvent`; named keyboard suites: `app/settings/keybindings.test.ts`, `app/useCommandKeybindings.test.tsx`, `features/settings/settingsKeyboard.test.ts`, `features/settings/sections/KeybindingsSection.test.tsx`, `features/workbench/inlineChat/keybinding.test.ts`; focus trap / Escape / return focus in `components/Dialog.test.tsx` | jsdom only — no real-browser focus or keyboard-trap audit |
| Desktop ARIA in component tests | **Verified (component level)** | **38** test files assert `aria-*` attributes; **101** query by role; e.g. `SettingsDialog.test.tsx`, `CommandPalette.test.tsx`, `LspOverlay.test.tsx`, `ScopeSelector.test.tsx`, `EnterpriseSurfacesPage.test.tsx` | No automated axe/ARIA rule sweep on Desktop or web build |
| Mobile accessibility labels | **Verified (unit)** | `mobile/src/a11y/labels.ts` + `mobile/src/a11y/labels.test.ts`: accessible names, known role set, duplicate-label detection, live regions for `status`, **48 dp** minimum touch target (`DEFAULT_MIN_TARGET = 48`, `labels.ts:83-87`) | No device / TalkBack / Switch Access pass recorded here |
| axe sweep | **No committed artifact** | `scripts/capture-lab-console-screens.mjs:60-70, 124, 151-171` runs axe-core only if it is installed and otherwise prints `axe skipped (axe-core not found)`; repo search for `*axe*.json` / `*axe*.html` returns nothing; `desktop/src` has **0** `axe` matches; `docs/lab/OPERATIONS-CONSOLE.md` records a 2026-12-19 zero-violation run with no artifact | Lab console only; not Desktop, not web build |
| macOS / Windows HIG review | **Missing** | No HIG checklist or platform review doc exists (`docs/desktop/` holds only `AGENTS.md`, `RELEASE.md`, `VISUAL-EVIDENCE.md`); `docs/release/desktop-native-e2e.md` records native smoke on Linux only | No Windows native runner; no macOS review |
| Width matrix | **Verified (jsdom)** | `desktop/src/qa/widthMatrix.test.tsx`; `desktop/evidence/width-matrix/README.md` (15/15 across 320/768/1440 per `INDUSTRY-STANDARDS.md`) | Layout assertions, not visual or focus-order checks |
| 320 px Settings rail squeeze | **Recorded gap, not fixed** | `docs/experience/SCREENS-AND-FLOWS.md:470-476`; `docs/desktop/VISUAL-EVIDENCE.md` | Settings keeps its 200 px rail at 320 px and squeezes the content column |
| Inspector tab overflow | **Recorded gap, not fixed** | `docs/experience/SCREENS-AND-FLOWS.md:470-476`; `desktop/evidence/responsive-matrix/INDEX.md` | Last five tabs (`tests`, `checkpoints`, `terminal`, `details`, `git`) sit beyond the initial scroll position at every width |
| TUI/CLI journey tests | **Missing** | `docs/experience/SCREENS-AND-FLOWS.md:477-482`; frame/registry evidence exists under `docs/validation/evidence/cli/` (e.g. `cli-05-approval-frames.json`, `cli-09-slash-registry.json`) | No end-to-end journey equivalent to `desktop/src/e2e/desktopJourneys.test.tsx` |

---

## 4. Gaps and next steps

### P0 — release-blocking accessibility evidence

| # | Gap | Files | Next step |
|---|---|---|---|
| P0-1 | No real-browser keyboard / focus / target-size audit on Desktop; all keyboard evidence is jsdom | `desktop/src/e2e/`, `desktop/src/qa/widthMatrix.test.tsx` | Add a Playwright pass that tabs through every surface at 320/768/1440, checks focus visibility, focus traps, Escape order, 24×24 CSS px targets, and commits the JSON result |
| P0-2 | No committed axe artifact; Desktop and web build are never axe-swept | `scripts/capture-lab-console-screens.mjs`, `desktop/package.json`, `.github/workflows/ci.yml` | Make axe-core a required dev dependency for the QA script, fail when skipped, run it on Desktop + web build, commit JSON under `desktop/evidence/a11y/` |
| P0-3 | No macOS / Windows platform-convention (HIG) review; Windows native smoke unsupported | `docs/release/desktop-native-e2e.md`, `desktop/src-tauri/tauri.macos.conf.json`, `tauri.windows.conf.json` | Write `docs/experience/PLATFORM-HIG-CHECKLIST.md` and add a Windows native runner job |
| P0-4 | `docs/experience/INDUSTRY-STANDARDS.md` contradicts `ci.yml` on the contrast gate (says not in CI; it is at `ci.yml:90`) | `docs/experience/INDUSTRY-STANDARDS.md:61, 97` | Reconcile the standards page with `ci.yml` so the evidence table is truthful |

### P1 — keyboard and ARIA correctness

| # | Gap | Files | Next step |
|---|---|---|---|
| P1-1 | `Ctrl+K` is matched by both `DesktopSidebar` and the shell dispatcher; precedence depends on listener registration order; `isCommandPaletteShortcut` is test-only | `DesktopSidebar.tsx:224-252`, `App.tsx:589-601`, `CommandPalette.tsx:54-62`, `useCommandKeybindings.test.tsx` | Give the chord one owner (e.g. sidebar only handles it when the Sessions search is mounted and visible; shell handles palette otherwise) and add a test pinning the behaviour on Sessions, other destinations and narrow drawer |
| P1-2 | Composer slash-command menu is a `role="listbox"` with no keyboard navigation, `aria-selected={false}` on every option and no `aria-activedescendant` | `Composer.tsx:537-562` | Add `↑`/`↓`/`Enter`/`Tab`/`Escape` handling, an active index, and `aria-activedescendant`; extend `Composer` tests |
| P1-3 | No `aria-keyshortcuts` anywhere in Desktop | `desktop/src` (0 matches) | Add `aria-keyshortcuts` to the sidebar buttons, palette rows and menu triggers whose chords are known, with a test in `DesktopSidebar`/`CommandPalette` suites |
| P1-4 | Inspector tab strip has no arrow-key roving tabindex (ARIA tabs pattern), and five tabs overflow at every width | `Inspector.tsx:220-233`, `Inspector.module.css`, `desktop/evidence/responsive-matrix/INDEX.md` | Decide the IA (collapse or scroll affordance), add `←`/`→`/`Home`/`End` roving focus, and assert it in `Inspector.test.tsx` |
| P1-5 | 320 px Settings rail (200 px) squeezes content | `SettingsDialog.tsx`, `docs/desktop/VISUAL-EVIDENCE.md` | Collapse the rail to an icon/section picker below the narrow breakpoint; add a width-matrix case |
| P1-6 | LSP symbol picker source tabs (`role="tab"`) have no arrow-key roving; LSP overlay list lacks `Home`/`End` on the inline handler (only the outer handler has them) | `LspSymbolPicker.tsx:197-233, 261-276`, `LspResultsPanel.tsx:71-102` | Unify on one listbox handler and add roving focus to the two tabs; extend `LspOverlay.test.tsx` |
| P1-7 | No desktop 24×24 CSS px target-size rule or test (WCAG 2.2 §2.5.8) | `desktop/src/styles/tokens.css`, component CSS modules | Add a size token + lint/test for interactive controls, or document an exception list |

### P2 — documentation and polish

| # | Gap | Files | Next step |
|---|---|---|---|
| P2-1 | TUI Help overlay shortcut list omits `Ctrl+Y`, `Ctrl+T`, `Alt+↑/↓`, `PageUp`/`PageDown`, `End`/`Ctrl+End`, `Alt+M`, `Ctrl+U`, the model-switch prompt keys and picker keys | `HelpOverlay.tsx:30-39` vs `App.tsx:573-577, 1476-1529`, `use-transcript-scroll.ts:104-121`, `InputBox.tsx:306-477`, `ModelSwitchPrompt.tsx:28-36` | Sync `KEYBOARD_SHORTCUTS` with the handlers and add a test that keeps them aligned |
| P2-2 | Command-palette footer strings (`↑↓ navigate`, `↵ select`, `esc close`) and LSP "Symbol source" label are hard-coded English | `CommandPalette.tsx:413-417`, `LspSymbolPicker.tsx:197` | Move into the i18n catalogs (`desktop/src/app/i18n.*.ts`) |
| P2-3 | No user-facing Desktop shortcut cheat-sheet surface; discoverability relies on sidebar hints and palette rows | `desktop/src/features/navigation/CommandPalette.tsx`, `KeybindingsSection.tsx` | Add a read-only "Keyboard shortcuts" list in Settings → Keybindings rendered from `KEYBINDING_COMMANDS` |
| P2-4 | No TUI/CLI journey tests for keyboard flows (first-run, approval, receipt verify) | `src/cli/__tests__/`, `src/tui/__tests__/`, `desktop/src/e2e/desktopJourneys.test.tsx` as model | Add mirrored journey tests beside the existing TUI unit suites |

---

## 5. Verification performed for this page

Run from the repository root in the `dirgha-desktop-show` worktree on 2026-12-21
(light, read-only commands only):

| Check | Command | Result |
|---|---|---|
| Palette count and names | `node -e "const t=require('./design/tokens.json'); console.log(Object.keys(t.semantic.color).length, Object.keys(t.semantic.color).join(','))"` | `7 light,dark,paper,midnight,sand,sand-dark,contrast` |
| Contrast pairs | `node --input-type=module -e "import {contrastChecks} from './scripts/design-conformance.mjs'; import fs from 'node:fs'; const r=contrastChecks(JSON.parse(fs.readFileSync('design/tokens.json','utf8'))); console.log('checks='+r.checks,'failures='+r.failures.length)"` | `checks=518 failures=0` |
| Slash command count | `(Select-String -Path src/cli/slash/manifest.ts -Pattern '^\s{4}name: "').Count` | `46` entries, `8` with aliases |
| Desktop test files | walk `desktop/src` for `*.test.ts(x)` | `280` files; `26` contain `keyDown`/`KeyboardEvent`; `38` reference `aria-*`; `101` query by role |
| `aria-keyshortcuts` | `grep` over `desktop/src` | `0` matches |
| axe references | search `desktop/src` and repo for `*axe*.json` / `*axe*.html` | `0` in `desktop/src`; `0` committed artifacts |
| Contrast gate in CI | `Select-String -Path .github/workflows/*.yml -Pattern "design-conformance"` | `.github/workflows/ci.yml:90` |
| Keybinding catalogue size | read `desktop/src/app/settings/keybindings.ts` | `7` entries (`nav.command-palette`, `nav.settings`, `action.new-thread`, `action.open-project`, `view.toggle-sidebar`, `view.toggle-inspector`, `view.transcript-cycle`) |
| Cited paths exist | `Test-Path` on every path cited above | all `True` |
