# Keyboard and accessibility reference

This page is the grounded map of every keyboard shortcut and every
accessibility guarantee that exists in the product today, plus an honest list
of what is **not** yet covered. Every shortcut below was read from source on
2026-12-21, updated for the S5 fixes on main (commit `3da898ab`), the S6
slash-menu highlight on main (commit `cf375388`) and the S7 fixes on main
(commits `6e623dfd`, `fadd4be2`, `5d4d6400`, `1ed57125`, `27686fa7`,
`291ae7cb`, `1613dbe8`); nothing here is aspirational. If a key is only
exercised by a test or only described in a doc, the row says so.

Related documents: [`docs/experience/SCREENS-AND-FLOWS.md`](SCREENS-AND-FLOWS.md),
[`docs/experience/INDUSTRY-STANDARDS.md`](INDUSTRY-STANDARDS.md),
[`docs/CLI-A11Y-THEMES.md`](../CLI-A11Y-THEMES.md),
[`docs/DESIGN.md`](../DESIGN.md).

## Summary counts (from source)

| Surface | Count | Where |
|---|---|---|
| Desktop — global, user-remappable shell chords | **7** | `KEYBINDING_COMMANDS` in `desktop/src/app/settings/keybindings.ts:42-99` |
| Desktop — editor-scoped, user-remappable chord | **1** (default `Mod+K`) | `DEFAULT_INLINE_CHAT_KEYBINDING` in `desktop/src/features/workbench/inlineChat/keybinding.ts:22-27` |
| Desktop — fixed surface-local key behaviours | **45 rows** across 24 source files (table in §1.3) | listed per component below |
| Desktop — `aria-keyshortcuts` attributes | **2** (both in `Inspector.tsx`: review-panel aside and close button); **0** elsewhere | `desktop/src/features/inspector/Inspector.tsx:287, 316` |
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
| `Ctrl+K` | `⌘K` | Open command palette — single owner `useCommandKeybindings` (see note) | `keybindings.ts:43-50`; `App.tsx:589-591`; `useCommandKeybindings.ts:21-23, 55-72` |
| `Ctrl+,` | `⌘,` | Open Settings (when already open, re-focuses the Settings search field) | `keybindings.ts:51-58`; `App.tsx:592`; `settingsKeyboard.ts:15-22`; `SettingsDialog.tsx:280-287` |
| `Ctrl+N` | `⌘N` | New Session | `keybindings.ts:59-66`; `DesktopSidebar.tsx:241-248` |
| `Ctrl+Shift+O` | `⇧⌘O` | Open project folder | `keybindings.ts:67-74`; `App.tsx:594-596` |
| `Ctrl+B` | `⌘B` | Toggle navigation pane | `keybindings.ts:75-82`; `App.tsx:597` |
| `Ctrl+Shift+B` | `⇧⌘B` | Toggle review panel (inspector) | `keybindings.ts:83-90`; `App.tsx:598-600` |
| `Ctrl+O` | `Ctrl+O` (literal default) | Cycle transcript detail: Normal → Verbose → Summary | `keybindings.ts:91-98`; `desktop/src/features/thread/transcriptMode.ts:50-69` |

**Note on `Ctrl+K` / `⌘K` (resolved in S5, commit `3da898ab`).**
`useCommandKeybindings` is now the **single owner** of `nav.command-palette`
(`useCommandKeybindings.ts:21-23, 55-72`). `DesktopSidebar` no longer listens
for the palette chord and no longer advertises `{modKey()}K` on the Sessions
search field; its window listener handles only `action.new-thread`
(`DesktopSidebar.tsx:215-244`) and ignores `defaultPrevented`, composing and
repeated events. The shell dispatcher still ignores keydowns typed into a text
field, so `Ctrl+K` inside Sessions search stays with the input. Tests pin all
three cases: `useCommandKeybindings.test.tsx` ("owns Ctrl+K: one press calls
the palette once and prevents the default"; "does not toggle the palette for
Ctrl+K typed into the Sessions search field") and
`DesktopSidebar.test.tsx:121-181` (palette opens once, search stays unfocused,
search no longer advertises the chord, `Ctrl+K` inside the field is left to the
input, New Session keeps its own chord). `isCommandPaletteShortcut`
(`CommandPalette.tsx:54-62`) remains a pure predicate used **only by tests**
(`CommandPalette.test.tsx:148-161`), not by the production dispatcher.

**Remapping rules** (`keybindings.ts:120-151, 200-266`; `chords` UI in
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
| `↑` / `↓` | Move selection in the command palette list (cmdk) | `CommandPalette.tsx:265-293, 413-417` |
| `Enter` | Run the highlighted palette command / open file / switch Session | `CommandPalette.tsx:246-252, 328-331, 355-358` |
| `Escape` | Close the palette (via the Dialog layer) | `CommandPalette.tsx:266-272`; `CommandPalette.test.tsx:262` |
| `/` | Focus the Settings search field when Settings is open and focus is not already in an editable control | `desktop/src/features/settings/settingsKeyboard.ts:24-54`; `SettingsDialog.tsx:288-293` |
| `↓` / `↑` in Settings search | Move through results (wraps) | `SettingsDialog.tsx:298-312` |
| `Enter` in Settings search | Open the active result | `SettingsDialog.tsx:313-318` |
| `Escape` in Settings search | Clear the query and stay in Settings (stops propagation) | `SettingsDialog.tsx:319-325` |
| `Escape` in Sessions search | Clear and blur the field without dismissing an outer layer (`preventDefault` + `stopPropagation`) | `desktop/src/features/navigation/DesktopSidebar.tsx:299-312` |

The Settings search input is an ARIA combobox with `aria-expanded`,
`aria-controls`, `aria-activedescendant` and a `role="listbox"` result list
(`SettingsDialog.tsx:390-403, 446-453`). The command palette uses cmdk's
listbox semantics inside the shared `Dialog` (`role="dialog"`,
`aria-modal`, labelled; `CommandPalette.tsx:265-292`).

### 1.3 Surface-local keys (fixed, not remappable)

| Surface | Key | Action | Source |
|---|---|---|---|
| Composer | `Enter` | Send; while a Turn runs, steer or queue according to the busy-Enter preference | `desktop/src/features/execution/Composer.tsx:513-529` |
| Composer | `Ctrl/Cmd+Enter` | While busy, perform the other verb (queue ↔ steer) | `Composer.tsx:519-527` |
| Composer | `Shift+Enter` | Insert a newline (textarea default; Enter handler excludes Shift) | `Composer.tsx:513-516` |
| Composer | `↑` | Browse older prompt history when the prompt is empty or already browsing | `Composer.tsx:530-539` |
| Composer | `↓` | Browse newer prompt history while browsing | `Composer.tsx:539-547` |
| Composer | `Escape` | Cancel active dictation | `Composer.tsx:461-465` |
| Composer slash menu | `↑` / `↓` | Move the active command option (clamped at ends; resets on prompt edit; active option scrolled into view) | `Composer.tsx:404-430, 472-493` |
| Composer slash menu | `Enter` / `Tab` | Accept the active command into the prompt and close the menu (next `Enter` submits) | `Composer.tsx:494-511` |
| Composer slash menu | `Escape` / `Shift+Tab` | Dismiss the menu without sending; editing the prompt reopens matching suggestions | `Composer.tsx:467-471, 494-498` |
| Composer slash menu (ARIA) | — | Textarea exposes `aria-controls` (menu id) and `aria-activedescendant` (active option id); menu is `role="listbox"` with `role="option"` and `aria-selected={index === active}`; active option highlighted via `[aria-selected="true"]` in CSS (S6 `cf375388`) | `Composer.tsx:619-644`; `Composer.module.css:279-283` |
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
(`{modKey()}N`; the Sessions search field no longer advertises `{modKey()}K`
since S5), the palette rows (`command.keybinding`), the composer hint
(`↵ queue · {{modKey}}↵ steer`), and the inline-chat header. Programmatic
`aria-keyshortcuts` now exists on exactly **2** elements in `desktop/src`:
the review-panel `<aside>` and its close button in `Inspector.tsx:287, 316`,
computed from the effective `view.toggle-inspector` chord and asserted in
`InspectorKeyboard.test.tsx:189-197`. Everywhere else (sidebar buttons,
palette rows, menu triggers) still has **0** `aria-keyshortcuts` — see
Gaps P1-3.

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

## 3. Accessibility evidence audit (what exists in-repo today)

| Area | Status | Evidence in repo | Honest limit |
|---|---|---|---|
| Token contrast gate | **Verified, in CI** | `scripts/design-conformance.mjs` (`contrastChecks` at `:172-239`); 7 semantic palettes (`light, dark, paper, midnight, sand, sand-dark, contrast`) × **518 contrast pairs**, 0 failures, re-computed from `design/tokens.json` on 2026-12-21; CLI `mono-dark`/`mono-light` included; runs in `.github/workflows/ci.yml:89-90` (`node scripts/design-conformance.mjs --check`) | Covers semantic palettes + CLI mono themes only, not web console or mobile palettes. `docs/experience/INDUSTRY-STANDARDS.md` now records the CI wiring (reconciled in S7 `1613dbe8`). |
| CLI a11y themes | **Verified** | `src/tui/__tests__/a11y-themes.test.ts`; `docs/CLI-A11Y-THEMES.md` | Contrast/plain-output assertions, not a screen-reader run |
| Desktop keyboard/keybinding unit tests | **Verified** | 283 test files under `desktop/src`; **29** contain `keyDown`/`KeyboardEvent`; named keyboard suites: `app/settings/keybindings.test.ts`, `app/useCommandKeybindings.test.tsx`, `features/settings/settingsKeyboard.test.ts`, `features/settings/sections/KeybindingsSection.test.tsx`, `features/workbench/inlineChat/keybinding.test.ts`, `features/inspector/InspectorKeyboard.test.tsx`, `features/execution/TranscriptModePicker.test.tsx`; slash-menu keys in `features/execution/Composer.test.tsx:153-256`; Ctrl+K ownership in `features/navigation/DesktopSidebar.test.tsx:121-181`; focus trap / Escape / return focus in `components/Dialog.test.tsx`; narrow-width Settings rules in `features/settings/SettingsDialog.test.tsx:644-660` | jsdom only — no real-browser focus or keyboard-trap audit; the Settings narrow-width test asserts CSS text, not rendered layout |
| Desktop ARIA in component tests | **Verified (component level)** | **40** test files assert `aria-*` attributes; **103** query by role; e.g. `SettingsDialog.test.tsx`, `CommandPalette.test.tsx`, `LspOverlay.test.tsx`, `ScopeSelector.test.tsx`, `EnterpriseSurfacesPage.test.tsx`, `InspectorKeyboard.test.tsx` | No automated axe/ARIA rule sweep on Desktop or web build |
| `aria-keyshortcuts` coverage | **Partial (S5)** | **2** production attributes, both in `Inspector.tsx:287, 316` (review-panel aside + close button), computed from `effectiveChord("view.toggle-inspector")` and asserted in `InspectorKeyboard.test.tsx:189-197`; **0** elsewhere in `desktop/src` | Sidebar buttons, palette rows and menu triggers still expose none — see Gaps P1-3 |
| Composer slash menu keyboard + ARIA | **Verified (unit)** | `Composer.tsx:404-430, 466-512, 619-644`; `Composer.test.tsx:143-256` (open, `↑`/`↓`, `Enter` accept then submit, `Escape` dismiss, `Tab` complete, click); active highlight CSS `Composer.module.css:279-283` (S6 `cf375388`, on main) | jsdom only; no real screen-reader pass |
| Inspector tabs roving + ARIA | **Verified (unit); overflow fixed S7** | `Inspector.tsx:96-110, 202-218, 223-235, 284-327`; `InspectorKeyboard.test.tsx` (roving tabindex, `←`/`→`/`Home`/`End`, click selection, `aria-keyshortcuts`); S7 `5d4d6400`: `Inspector.module.css:12-73` (`.tabs` horizontal scroll, thin scrollbar, edge fade, `prefers-reduced-motion` override) and `Inspector.tsx:223-235` (`scrollIntoView` on every tab change, instant on restored tab) | No unit test pins the `scrollIntoView` reveal; no fresh rendered screenshot — `desktop/evidence/responsive-matrix/INDEX.md` predates the fix |
| Transcript-mode hint remap | **Fixed (S7 `1ed57125`, `27686fa7`)** | `TranscriptModePicker.tsx:14-70` reads the effective chord for `view.transcript-cycle` through `effectiveKeybinding` + `useSyncExternalStore` and appends it to the label in the `title` (label itself carries no chord); `TranscriptModePicker.test.tsx:60-112` covers default chord, remapped chord, live remap while mounted, macOS glyphs, translated label and mode change; unused hardcoded `composer.transcript.title` key removed from `i18n.zh-CN.ts` (`27686fa7`, label now at `:1051`) | Hint is in the `title` tooltip only; no real-browser/screen-reader pass |
| Mobile accessibility labels | **Verified (unit)** | `mobile/src/a11y/labels.ts` + `mobile/src/a11y/labels.test.ts`: accessible names, known role set, duplicate-label detection, live regions for `status`, **48 dp** minimum touch target (`DEFAULT_MIN_TARGET = 48`, `labels.ts:83-87`) | No device / TalkBack / Switch Access pass recorded here |
| axe sweep | **No committed artifact** | `scripts/capture-lab-console-screens.mjs:60-70, 124, 151-171` runs axe-core only if it is installed and otherwise prints `axe skipped (axe-core not found)`; repo search for `*axe*.json` / `*axe*.html` returns nothing; `desktop/src` has **0** `axe` matches; `docs/lab/OPERATIONS-CONSOLE.md` records a 2026-12-19 zero-violation run with no artifact | Lab console only; not Desktop, not web build |
| macOS / Windows HIG review | **Missing** | No HIG checklist or platform review doc exists (`docs/desktop/` holds only `AGENTS.md`, `RELEASE.md`, `VISUAL-EVIDENCE.md`); `docs/release/desktop-native-e2e.md` records native smoke on Linux only | No Windows native runner; no macOS review |
| Width matrix | **Verified (jsdom)** | `desktop/src/qa/widthMatrix.test.tsx`; `desktop/evidence/width-matrix/README.md` (15/15 across 320/768/1440 per `INDUSTRY-STANDARDS.md`) | Layout assertions, not visual or focus-order checks |
| 320 px Settings rail squeeze | **Fixed (S7 `fadd4be2`)** | `SettingsDialog.module.css:398-450` (`@media (max-width: 560px)`: single-column body, rail becomes a horizontal scrollable strip above content, rail stays in DOM/focus order, header wraps); `SettingsDialog.test.tsx:644-660` asserts the narrow CSS rules (no `display: none` on `.rail`) | CSS text assertion only, not a rendered layout check; screenshots in `docs/desktop/VISUAL-EVIDENCE.md` and `SCREENS-AND-FLOWS.md` §"Resolved" predate the fix; no new width-matrix case |
| Inspector tab overflow | **Fixed (S7 `5d4d6400`)** | `Inspector.module.css:12-73`; `Inspector.tsx:223-235`; `docs/experience/SCREENS-AND-FLOWS.md` §"Resolved" item 7 | No unit test for `scrollIntoView`; no fresh rendered capture — `desktop/evidence/responsive-matrix/INDEX.md` predates the fix |
| TUI/CLI journey tests | **Missing** | `docs/experience/SCREENS-AND-FLOWS.md` §"3. Honest gaps" item 8; frame/registry evidence exists under `docs/validation/evidence/cli/` (e.g. `cli-05-approval-frames.json`, `cli-09-slash-registry.json`) | No end-to-end journey equivalent to `desktop/src/e2e/desktopJourneys.test.tsx` |
| TUI Help overlay shortcut list | **Fixed (S7 `291ae7cb`)** | `src/tui/ink/components/HelpOverlay.tsx:36-58` (`KEYBOARD_SHORTCUTS`, 21 entries covering `Enter`, `Ctrl+C/M/H/U/Y/T/E`, `?`, `Alt+M`, `Alt+↑/↓`, history, `Tab`/`Shift+Tab`, `PgUp`/`PgDn`, `End`/`Ctrl+End`, `Esc`, `i`, approval and failover keys, picker keys); `src/tui/__tests__/help-overlay.test.tsx:79-124` (renders every entry, covers wired keys, no duplicates) | Test asserts a hard-coded list of wired keys against `KEYBOARD_SHORTCUTS`; it does not parse the handlers, so a new key still needs a manual list update |
| Desktop 24×24 CSS px target size | **Fixed (S7 `6e623dfd`)** | `desktop/src/styles/tokens.css:119` defines `--target-size-min: 24px`; `tokens.css:122-125` applies `min-width`/`min-height: var(--target-size-min)` to `:where(button:has(> svg))` (icon-only buttons) | Scoped to buttons with a direct SVG child; text buttons, selects and inputs rely on natural size; token is not yet in `design/tokens.json`; no automated target-size test or real-browser audit (P0-1) |

---

## 4. Gaps and next steps

Status legend: **Open** = not addressed on main; **Partially fixed** = part of the gap closed in an earlier wave, remainder still open; **Fixed** = closed on main with evidence (S5 `3da898ab`, S6 `cf375388`, S7 commits `6e623dfd`, `fadd4be2`, `5d4d6400`, `1ed57125`, `27686fa7`, `291ae7cb`, `1613dbe8`).

### P0 — release-blocking accessibility evidence

| # | Status | Gap | Files | Next step |
|---|---|---|---|---|
| P0-1 | **Open** | No real-browser keyboard / focus / target-size audit on Desktop; all keyboard evidence is jsdom | `desktop/src/e2e/`, `desktop/src/qa/widthMatrix.test.tsx` | Add a Playwright pass that tabs through every surface at 320/768/1440, checks focus visibility, focus traps, Escape order, 24×24 CSS px targets, and commits the JSON result |
| P0-2 | **Open** | No committed axe artifact; Desktop and web build are never axe-swept | `scripts/capture-lab-console-screens.mjs`, `desktop/package.json`, `.github/workflows/ci.yml` | Make axe-core a required dev dependency for the QA script, fail when skipped, run it on Desktop + web build, commit JSON under `desktop/evidence/a11y/` |
| P0-3 | **Open** | No macOS / Windows platform-convention (HIG) review; Windows native smoke unsupported | `docs/release/desktop-native-e2e.md`, `desktop/src-tauri/tauri.macos.conf.json`, `tauri.windows.conf.json` | Write `docs/experience/PLATFORM-HIG-CHECKLIST.md` and add a Windows native runner job |
| P0-4 | **Fixed** (S7 `1613dbe8`) | `docs/experience/INDUSTRY-STANDARDS.md` contradicted `ci.yml` on the contrast gate (said not in CI; it is at `ci.yml:90`) | `docs/experience/INDUSTRY-STANDARDS.md` (contrast row now says wired into CI; old "not in CI" gap row replaced with "Resolved") | None — reconciled in S7 |

### P1 — keyboard and ARIA correctness

| # | Status | Gap | Files | Next step |
|---|---|---|---|---|
| P1-1 | **Fixed** (S5 `3da898ab`) | `Ctrl+K` had two listeners (sidebar + shell dispatcher); precedence depended on registration order; `isCommandPaletteShortcut` is test-only | Evidence: `useCommandKeybindings.ts:21-23, 55-72` (single owner), `DesktopSidebar.tsx:215-244` (palette chord removed, only `action.new-thread` remains), tests `useCommandKeybindings.test.tsx` ("owns Ctrl+K…", "does not toggle the palette for Ctrl+K typed into the Sessions search field") and `DesktopSidebar.test.tsx:121-181` | None — keep the tests as the regression guard; `isCommandPaletteShortcut` still exists only for tests |
| P1-2 | **Fixed** (S5 `3da898ab`; S6 `cf375388`) | Composer slash-command menu had no keyboard navigation, `aria-selected={false}` on every option and no `aria-activedescendant` | Evidence: `Composer.tsx:404-430, 466-512, 619-644` (`↑`/`↓`/`Enter`/`Tab`/`Escape`/`Shift+Tab`, active index, `aria-controls`, `aria-activedescendant`, per-option `aria-selected`); `Composer.test.tsx:143-256`; active CSS highlight `Composer.module.css:279-283` (`.commandMenu button[aria-selected="true"]`, committed in S6 `cf375388`) | None — keep the existing tests as the regression guard |
| P1-3 | **Partially fixed** (S5 `3da898ab`) — **Open** | No `aria-keyshortcuts` anywhere in Desktop | Fixed: 2 attributes in `Inspector.tsx:287, 316` (review-panel aside + close button, from effective `view.toggle-inspector`), test `InspectorKeyboard.test.tsx:189-197`. Still 0 in sidebar buttons, palette rows, menu triggers | Add `aria-keyshortcuts` to the sidebar buttons, palette rows and menu triggers whose chords are known, with tests in `DesktopSidebar`/`CommandPalette` suites |
| P1-4 | **Fixed** (S5 `3da898ab` roving; S7 `5d4d6400` overflow) | Inspector tab strip had no arrow-key roving tabindex (ARIA tabs pattern), and five tabs overflowed at every width | Evidence: `Inspector.tsx:202-218, 284-327` (roving `tabIndex`, `←`/`→`/`Home`/`End`, `aria-controls`/`tabpanel`/`aria-labelledby`), tests `InspectorKeyboard.test.tsx` ("uses a roving tabindex…", "moves selection and focus with ArrowLeft, ArrowRight, Home and End", "keeps click selection working…"); S7 `5d4d6400` makes `.tabs` a horizontal scroller with thin scrollbar and edge fade (`Inspector.module.css:12-73`) and scrolls the active tab into view on every change (`Inspector.tsx:223-235`) | None required; optional follow-ups: add a jsdom assertion for the `scrollIntoView` reveal and refresh the responsive-matrix screenshots |
| P1-5 | **Fixed** (S7 `fadd4be2`) | 320 px Settings rail (200 px) squeezed content | `SettingsDialog.module.css:398-450` (`@media (max-width: 560px)`: body stacks to one column, rail becomes a horizontal scrollable strip above content instead of being hidden); `SettingsDialog.test.tsx:644-660` asserts the narrow rules | None required; optional: add a width-matrix case and refresh the 320 px screenshot (CSS assertions only today, no rendered capture after the fix) |
| P1-6 | **Open** | LSP symbol picker source tabs (`role="tab"`) have no arrow-key roving; LSP overlay list lacks `Home`/`End` on the inline handler (only the outer handler has them) | `LspSymbolPicker.tsx:197-233, 261-276`, `LspResultsPanel.tsx:71-102` | Unify on one listbox handler and add roving focus to the two tabs; extend `LspOverlay.test.tsx` |
| P1-7 | **Fixed** (S7 `6e623dfd`) | No desktop 24×24 CSS px target-size rule (WCAG 2.2 §2.5.8) | `desktop/src/styles/tokens.css:119, 122-125` (`--target-size-min: 24px`; `:where(button:has(> svg))` min-width/min-height) | Scoped to icon-only buttons with a direct SVG child; no automated target-size test or real-browser audit; token not yet emitted from `design/tokens.json` — move it into the token source and add a computed-style audit in P0-1 |
| P1-8 | **Fixed** (S7 `1ed57125`; key cleanup `27686fa7`) | `TranscriptModePicker` tooltip/label hardcoded `Ctrl+O` even though `view.transcript-cycle` is remappable (default `Ctrl+O`) | `desktop/src/features/execution/TranscriptModePicker.tsx:14-70` (effective chord via `effectiveKeybinding` + `useSyncExternalStore`, appended to the label in `title`); `TranscriptModePicker.test.tsx:60-112` (default, remapped, live remap, macOS glyphs, translated label, mode change); `desktop/src/app/i18n.zh-CN.ts:1051` label has no chord and the unused `composer.transcript.title` key was removed in `27686fa7` | None — hint is tooltip-only and covered by unit tests |

### P2 — documentation and polish

| # | Status | Gap | Files | Next step |
|---|---|---|---|---|
| P2-1 | **Fixed** (S7 `291ae7cb`) | TUI Help overlay `KEYBOARD_SHORTCUTS` was stale: omitted `Ctrl+Y`, `Ctrl+T`, `Alt+↑/↓`, `PageUp`/`PageDown`, `End`/`Ctrl+End`, `Alt+M`, `Ctrl+U`, the model-switch prompt keys and picker keys | `src/tui/ink/components/HelpOverlay.tsx:36-58`; `src/tui/__tests__/help-overlay.test.tsx:79-124` | None required; the test checks a hard-coded wired-key list, so adding a new handler still means updating that list |
| P2-2 | **Open** | Command-palette footer strings (`↑↓ navigate`, `↵ select`, `esc close`) and LSP "Symbol source" label are hard-coded English | `CommandPalette.tsx:413-417`, `LspSymbolPicker.tsx:197` | Move into the i18n catalogs (`desktop/src/app/i18n.*.ts`) |
| P2-3 | **Open** | No user-facing Desktop shortcut cheat-sheet surface; discoverability relies on sidebar hints and palette rows | `desktop/src/features/navigation/CommandPalette.tsx`, `KeybindingsSection.tsx` | Add a read-only "Keyboard shortcuts" list in Settings → Keybindings rendered from `KEYBINDING_COMMANDS` |
| P2-4 | **Open** | No TUI/CLI journey tests for keyboard flows (first-run, approval, receipt verify) | `src/cli/__tests__/`, `src/tui/__tests__/`, `desktop/src/e2e/desktopJourneys.test.tsx` as model | Add mirrored journey tests beside the existing TUI unit suites |

---

## 5. Verification performed for this page

Run from the repository root in the `dirgha-desktop-show` worktree on 2026-12-21
(light, read-only commands only):

| Check | Command | Result |
|---|---|---|
| Palette count and names | `node -e "const t=require('./design/tokens.json'); console.log(Object.keys(t.semantic.color).length, Object.keys(t.semantic.color).join(','))"` | `7 light,dark,paper,midnight,sand,sand-dark,contrast` |
| Contrast pairs | `node --input-type=module -e "import {contrastChecks} from './scripts/design-conformance.mjs'; import fs from 'node:fs'; const r=contrastChecks(JSON.parse(fs.readFileSync('design/tokens.json','utf8'))); console.log('checks='+r.checks,'failures='+r.failures.length)"` | `checks=518 failures=0` |
| Slash command count | `(Select-String -Path src/cli/slash/manifest.ts -Pattern '^\s{4}name: "').Count` | `46` entries, `8` with aliases |
| Desktop test files | `git ls-files desktop/src` filtered to `*.test.ts(x)` and `git grep -l` for key/ARIA queries | `283` files; `29` contain `keyDown`/`KeyboardEvent`; `40` reference `aria-*`; `103` query by role |
| `aria-keyshortcuts` | `git grep -n aria-keyshortcuts -- desktop/src` | `2` production attributes in `Inspector.tsx:287, 316` (line 96 is a doc comment; plus `InspectorKeyboard.test.tsx:189-197` assertions); `0` elsewhere |
| Slash-menu active highlight (S6 on main) | `git show --stat cf375388`; `Select-String aria-selected="true"` | `.commandMenu button[aria-selected="true"]` at `Composer.module.css:279-283`, committed in `cf375388` |
| S5 fixes on main | `git show --stat 3da898ab` | 15 files changed; a11y fixes in `useCommandKeybindings.ts`, `DesktopSidebar.tsx`, `Composer.tsx`, `Inspector.tsx`, `KeybindingsSection.tsx` plus tests |
| S7 fixes on main | `git show --stat 6e623dfd fadd4be2 5d4d6400 1ed57125 27686fa7 291ae7cb 1613dbe8` | 24px target token (`tokens.css`), narrow Settings rail (`SettingsDialog.module.css` + test), Inspector scroll/reveal (`Inspector.module.css`, `Inspector.tsx`), effective transcript chord (`TranscriptModePicker.tsx` + test), unused zh-CN key removed, HelpOverlay sync (`HelpOverlay.tsx` + `help-overlay.test.tsx`), INDUSTRY-STANDARDS reconciliation |
| HelpOverlay test presence | `Test-Path src/tui/__tests__/help-overlay.test.tsx`; `Select-String` for `it(` | file exists; 3 tests (`renders every KEYBOARD_SHORTCUTS entry`, `covers the keys wired in the TUI input handlers`, `has no duplicate entries`); not executed in this lane (laptop policy) |
| Docs truth gate | `node scripts/docs-truth.mjs` | `211 files, 0 unsupported claim(s), 29 allowlisted` |
| axe references | search `desktop/src` and repo for `*axe*.json` / `*axe*.html` | `0` in `desktop/src`; `0` committed artifacts |
| Contrast gate in CI | `Select-String -Path .github/workflows/*.yml -Pattern "design-conformance"` | `.github/workflows/ci.yml:90` |
| Keybinding catalogue size | read `desktop/src/app/settings/keybindings.ts` | `7` entries (`nav.command-palette`, `nav.settings`, `action.new-thread`, `action.open-project`, `view.toggle-sidebar`, `view.toggle-inspector`, `view.transcript-cycle`) |
| Cited paths exist | `Test-Path` on every path cited above (incl. `tokens.css`, `SettingsDialog.module.css`, `SettingsDialog.test.tsx`, `Inspector.module.css`, `Inspector.tsx`, `TranscriptModePicker.tsx`, `TranscriptModePicker.test.tsx`, `i18n.zh-CN.ts`, `HelpOverlay.tsx`, `help-overlay.test.tsx`, `INDUSTRY-STANDARDS.md`, `SCREENS-AND-FLOWS.md`) | all `True` |
