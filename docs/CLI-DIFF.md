# CLI Diff Review (`/diff`)

<!-- evidence: src/cli/slash/__tests__/diff.test.ts -->

`/diff` is a read-only diff review surface for the interactive CLI (both the
readline REPL and the Ink TUI). It renders working-tree, branch, and last-turn
changes as deterministic plain text with a file tree, per-file hunks, optional
split layout, and word wrap.

## Usage

```text
/diff [working|branch|last-turn] [auto|unified|split]
      [--base <ref>] [--wrap|--no-wrap] [--width N] [--height N]
```

| Argument | Meaning |
|---|---|
| `working` (default) | Staged + unstaged tracked changes vs `HEAD`, plus untracked files as new-file diffs. Aliases: `work`, `working-tree`, `wt`. |
| `branch` | Committed changes on `HEAD` since the merge-base with the base branch. Auto-detects `origin/HEAD`, `main`, `master`, `origin/main`, `origin/master`, or use `--base <ref>`. |
| `last-turn` | Unified diffs recorded from file-edit tools during the previous turn. When no edits were recorded, shows an honest empty state. Aliases: `last`, `turn`. |
| `auto` (default) | Split layout when the terminal is at least 100 columns wide, unified otherwise. |
| `unified` | Always unified layout. |
| `split` | Side-by-side layout; falls back to unified with a header note below 100 columns. |
| `--base <ref>` | Explicit base ref for `branch` scope. |
| `--wrap` / `--no-wrap` | Word-wrap long diff lines (default) or truncate them with `…`. |
| `--width N` / `--height N` | Override detected viewport dimensions (useful for piping and tests). |

`--scope <scope>` and `--layout <layout>` are also accepted.

## Examples

```text
/diff                         # working tree, auto layout
/diff branch --base main      # branch vs main
/diff branch split            # split if >= 100 cols, else unified
/diff working --no-wrap       # single-line truncated hunks
/diff last-turn               # previous turn's file edits
```

## Layout

- **Header**: scope, base ref (for `branch`), actual layout, file count, and
  `+added / -deleted` totals. If a patch was capped by the collector, the
  header notes how many raw lines were omitted.
- **File tree**: directories first, then files, with status (`M`, `A`, `D`,
  `R`, `?`) and per-file line stats.
- **Per-file sections**: file header, hunks, and diff lines. Binary files and
  oversized untracked files are labelled rather than rendered.
- **Unified mode**: `+ ` added, `- ` deleted, two-space context, `@@` hunk
  headers.
- **Split mode**: deletions on the left, additions on the right, context on
  both sides, separated by ` │ `. Wrapped rows stay aligned to their pane.
- **Truncation**: output is capped to the viewport height (or 200 lines when
  no height is known). The final line reports how many lines were omitted, so
  large diffs never flood the terminal.

## Determinism and safety

- **Read-only**: the collector only runs argv-based, read-only git commands
  (`rev-parse`, `symbolic-ref`, `merge-base`, `diff`, `ls-files`) with
  `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0`, so it never writes files,
  refreshes the index, or mutates git state.
- **No escape injection**: ANSI CSI/OSC sequences and control characters in
  diff content are stripped; the renderer itself emits plain text with no ANSI
  escapes.
- **Stable output**: files are sorted by path, no timestamps are included, and
  the same input + dimensions always produce the same lines. This makes the
  surface suitable for golden snapshot tests at 80x24 and 120x40.
- **Resize-safe TUI**: the `DiffView` Ink component reads live terminal
  dimensions during render, so resizing never produces torn or stale-width
  frames. Split layout appears at >= 100 columns and falls back to unified
  below that.

## Last-turn scope

File-edit tools attach a unified diff to their `tool_exec_end` metadata. The
interactive REPL and Ink TUI collect those diffs per turn in memory
(`TurnDiffTracker`), resetting on `agent_start` and publishing on `agent_end`.
`/diff last-turn` renders the published patch; if the previous turn made no
file edits, it reports:

```text
Diff · last turn · unified

No last-turn diff available (no file edits recorded in the previous turn).
```

## Programmatic use

- `src/diff/collect.ts` — read-only collectors (`collectWorkingDiff`,
  `collectBranchDiff`).
- `src/diff/parse.ts` — unified diff parser (`parseUnifiedDiff`,
  `snapshotFromPatch`).
- `src/diff/render.ts` — deterministic renderer (`renderDiffLines`,
  `renderDiffView`, `resolveLayout`).
- `src/cli/slash/diff.ts` — `/diff` argument parser and command.
- `src/tui/ink/components/DiffView.tsx` — resize-safe Ink component.
