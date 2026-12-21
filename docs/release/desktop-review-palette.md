# Desktop unified review surface and palette search (DESK-06 / DESK-19)

Status: **implemented and unit-tested in the desktop renderer; not yet
captured as a packaged-app screenshot.** Neutral parity scope: unified
changed-file review and command-palette file/Session search.

## Unified review Changes tab

`desktop/src/features/inspector/ChangesPanel.tsx` mounts `HunkReview`, a
single scrollable multibuffer over `workbench.diffs`:

- **Multibuffer:** every changed file renders as a `<section>` with a sticky
  `<header data-sticky-file-header>` inside one `role="region"` scroll
  container. File headers show path, status, `+additions` / `−deletions`, and
  wrap safely at narrow widths (320/768/1440 DOM coverage).
- **Collapse:** the header button toggles `aria-expanded` and hides the file
  body while keeping its header visible; `c` collapses the active file.
- **Split / unified:** the toolbar toggle writes `dirgha.diffView.v1` to
  `localStorage`; without a stored preference it defaults to split at
  container widths ≥ 620px and unified below. Both modes render the full diff
  table — react-diff-view stamps the selected view as `diff-split` /
  `diff-unified` on every file's `table.diff` (`ChangesPanel.test.tsx:592`).
  Switching view retains focus on the focused hunk (S18-3, `19029d39`):
  `HunkReview.chooseView` captures `data-hunk-key` before the rebuild and
  re-focuses that hunk after re-render, while the toggle keeps focus when
  itself focused (`HunkReview.tsx:123-136`; `ChangesPanel.test.tsx:607`).
- **Per-hunk review:** `HunkWidget` renders Accept/Reject controls for each
  non-meta hunk and calls `workbench.applyHunk` (existing `git/apply-hunk`
  revision-guarded store). Actions are disabled when the folder is untrusted,
  a Turn is active, the workbench is loading, or the file is binary/deleted.
- **Context expansion:** each file expands context 3 → 10 → 50 lines through
  `workbench.readFileForContext`; truncated reads disable expansion and show
  an explicit alert instead of pretending to expand.
- **Navigation and keyboard:** Next/Previous change buttons walk every
  reviewable hunk across files and expand a collapsed target file before
  focusing it. Keyboard: `j`/`k` or `n`/`p` move changes, `a`/`r`
  accept/reject, `[`/`]` focus previous/next file header, `c` collapse,
  Escape focuses the active file header. Shortcuts are ignored while typing or
  while a dialog is open. Accepted/rejected/error status is announced through
  `role="status" aria-live="polite"`.

## Command palette file and Session search

`desktop/src/features/navigation/paletteProviders.ts` holds injectable search
providers; `CommandPalette.tsx` debounces the query (120ms) before calling
them.

- **Files:** `createFileSearchProvider(runtime, threadId)` loads the workspace
  index lazily with `file/list` (depth 4, limit 750), caches it per Session,
  does not cache failures, and returns at most 20 fuzzy-ranked files (exact >
  prefix > substring > subsequence, basename bonus, directories excluded).
  Selecting a result calls `onSelectFile`; `App` opens the side pane and sends
  a `fileOpenRequest` so `SidePane` opens the file in its workbench File tab
  (after the existing unsaved-draft confirmation).
- **Sessions:** `createSessionSearchProvider(threads)` ranks by title, id and
  workspace path match with recency (`updatedAt`) as tie-breaker, bounded to
  12 results. Selecting a result switches to the Session through the existing
  palette handler. Empty queries keep the existing Recent group.
- **Ranking and keyboard:** provider rows are rendered before the command
  groups, keep their provider order, and the first ranked result is selected
  so Enter opens it; arrow keys walk the list. A provider error renders an
  explicit "File index is unavailable." status instead of silently returning
  nothing.
- **No regression:** the typed command registry (`commands.ts`, 60+ commands)
  and its keybinding hints remain behind cmdk's fuzzy filter; the custom filter
  only pins provider rows to their ranked order.

## Verified

```bash
cd desktop
npx vitest run src/features/inspector/ChangesPanel.test.tsx \
  src/features/inspector/HunkReview.test.tsx \
  src/features/navigation/CommandPalette.test.tsx \
  src/features/navigation/paletteProviders.test.ts \
  src/features/shell/SidePane.test.tsx
npx tsc --noEmit -p tsconfig.json
python3 ../app_server/inventory_methods.py --check
```

Tests cover: all files rendered with sticky headers and collapse state;
split/unified toggle persistence, rendered `diff-split`/`diff-unified` output
and focus retained on the focused hunk across the toggle (S18-3); 320/768/1440
DOM renders; `HunkReview.test.tsx` width-default/adaptation from the measured
container width, stored preference, idle surface and collapsed-header
retention; hunk accept/reject across files; Next/Previous and
`j`/`k`/`n`/`p`/`a`/`r`/`[`/`]`/`c`/Escape keyboard behavior; palette
debounce, fuzzy file ranking and bounds, Session title/id search, selection
actions, keyboard selection, and provider failure handling (blank query,
failing Session provider, synchronous throw, S18-2); `SidePane` file-request
opening.

## Honest limits

- Rendered PNG screenshots from a packaged app are not part of this change;
  width coverage is DOM-level in jsdom, and the S18-3 focus-retention check is
  a jsdom focus assertion, not a real-browser focus-order audit.
- File search covers the existing bounded `file/list` index (depth 4, 750
  entries), not an unbounded repository index.
- Session search covers the threads already loaded by the workspace controller;
  it does not fetch additional pages.
