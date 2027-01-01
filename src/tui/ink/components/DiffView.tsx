/**
 * Ink diff review surface.
 *
 * Renders the deterministic plain-text diff produced by
 * `renderDiffLines()` for the live terminal size. Resizing recomputes
 * the layout synchronously from live stdout dimensions, so split mode
 * appears at >= 100 columns and falls back to unified below that
 * without torn or stale-width frames.
 *
 * With `interactive`, the view gains a keyboard review loop: one file at a
 * time, hunk navigation that scrolls the hunk to the top, mark-reviewed
 * toggling per file, and a split/unified layout toggle. Without it the
 * rendered frame is exactly `renderDiffLines()` output, unchanged.
 */

import * as React from 'react';
import { Box, Text, useInput } from 'ink';
import {
  renderDiffLines,
  resolveLayout,
  type DiffLayout,
  type DiffSnapshot,
} from '../../../diff/index.js';
import { useTerminalSize } from '../use-terminal-size.js';

export interface DiffViewProps {
  snapshot: DiffSnapshot;
  layout?: DiffLayout;
  wordWrap?: boolean;
  maxLines?: number;
  /** Enables the keyboard review loop (file/hunk navigation, mark reviewed, layout toggle). */
  interactive?: boolean;
  /** Called when a file's reviewed state is toggled. */
  onReviewedChange?: (
    file: string,
    reviewed: boolean,
    reviewedFiles: ReadonlySet<string>,
  ) => void;
  /** Called when the user closes the interactive view (`q` or escape). */
  onExit?: () => void;
}

const HINTS = '←/→ file   ↑/↓ hunk   m mark reviewed   s split/unified   q close';

function isHunkHeader(line: string): boolean {
  return line.trimStart().startsWith('@@');
}

export function DiffView(props: DiffViewProps): React.JSX.Element {
  const { columns, rows } = useTerminalSize();
  const interactive = props.interactive === true;
  const files = props.snapshot.files;

  const [fileIndex, setFileIndex] = React.useState(0);
  const [hunkIndex, setHunkIndex] = React.useState(0);
  const [reviewed, setReviewed] = React.useState<ReadonlySet<string>>(() => new Set());
  const [layoutOverride, setLayoutOverride] = React.useState<'unified' | 'split' | null>(null);

  const safeFileIndex = files.length === 0 ? -1 : Math.min(fileIndex, files.length - 1);
  const currentFile = safeFileIndex >= 0 ? files[safeFileIndex] : undefined;
  const hunkCount = currentFile?.hunks.length ?? 0;
  const safeHunkIndex = hunkCount === 0 ? 0 : Math.min(hunkIndex, hunkCount - 1);
  const currentPath = currentFile?.path ?? '';
  const isReviewed = reviewed.has(currentPath);

  useInput(
    (input, key) => {
      if (files.length === 0) return;
      if (key.rightArrow || input === 'l' || input === 'n' || input === ']') {
        setFileIndex((index) => Math.min(index + 1, files.length - 1));
        setHunkIndex(0);
        return;
      }
      if (key.leftArrow || input === 'h' || input === 'p' || input === '[') {
        setFileIndex((index) => Math.max(index - 1, 0));
        setHunkIndex(0);
        return;
      }
      if (key.downArrow || input === 'j') {
        setHunkIndex((index) => Math.min(index + 1, Math.max(hunkCount - 1, 0)));
        return;
      }
      if (key.upArrow || input === 'k') {
        setHunkIndex((index) => Math.max(index - 1, 0));
        return;
      }
      if (input === 'm' || input === ' ') {
        const path = currentPath;
        if (path.length === 0) return;
        const next = new Set(reviewed);
        const nowReviewed = !next.has(path);
        if (nowReviewed) next.add(path);
        else next.delete(path);
        setReviewed(next);
        props.onReviewedChange?.(path, nowReviewed, next);
        return;
      }
      if (input === 's') {
        const shown = resolveLayout(layoutOverride ?? props.layout ?? 'auto', columns);
        setLayoutOverride(shown === 'split' ? 'unified' : 'split');
        return;
      }
      if (input === 'q' || key.escape) {
        props.onExit?.();
      }
    },
    { isActive: interactive },
  );

  const layout: DiffLayout = interactive
    ? (layoutOverride ?? props.layout ?? 'auto')
    : (props.layout ?? 'auto');
  const wordWrap = props.wordWrap ?? true;

  const rendered = React.useMemo(() => {
    if (interactive && currentFile !== undefined) {
      return renderDiffLines(
        { ...props.snapshot, files: [currentFile] },
        {
          width: columns,
          layout,
          wordWrap,
          // Render the whole file so hunk navigation can scroll past the first viewport.
          maxLines: props.maxLines ?? 10_000,
        },
      );
    }
    return renderDiffLines(props.snapshot, {
      width: columns,
      height: rows,
      layout,
      wordWrap,
      maxLines: props.maxLines,
    });
  }, [props.snapshot, currentFile, interactive, columns, rows, layout, wordWrap, props.maxLines]);

  if (!interactive) {
    return (
      <Box flexDirection="column">
        {rendered.lines.map((line, index) => (
          <Text key={index} wrap="truncate-end">
            {line.length > 0 ? line : ' '}
          </Text>
        ))}
      </Box>
    );
  }

  const hunkStarts = rendered.lines.reduce<number[]>((starts, line, index) => {
    if (isHunkHeader(line)) starts.push(index);
    return starts;
  }, []);
  const scrollStart = hunkStarts[safeHunkIndex] ?? 0;
  const viewportHeight = Math.max(1, rows - 2);
  const body = rendered.lines.slice(scrollStart, scrollStart + viewportHeight);
  const status =
    `Review · file ${safeFileIndex + 1}/${files.length} · ${currentPath}` +
    ` · hunk ${hunkCount === 0 ? 0 : safeHunkIndex + 1}/${hunkCount}` +
    ` · ${isReviewed ? 'reviewed' : 'unreviewed'}`;

  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">{status}</Text>
      {body.map((line, index) => (
        <Text key={index} wrap="truncate-end">
          {line.length > 0 ? line : ' '}
        </Text>
      ))}
      <Text wrap="truncate-end" dimColor>
        {HINTS}
      </Text>
    </Box>
  );
}
