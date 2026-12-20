/**
 * Ink diff review surface.
 *
 * Renders the deterministic plain-text diff produced by
 * `renderDiffLines()` for the live terminal size. Resizing recomputes
 * the layout synchronously from live stdout dimensions, so split mode
 * appears at >= 100 columns and falls back to unified below that
 * without torn or stale-width frames.
 */

import * as React from 'react';
import { Box, Text } from 'ink';
import {
  renderDiffLines,
  type DiffLayout,
  type DiffSnapshot,
} from '../../../diff/index.js';
import { useTerminalSize } from '../use-terminal-size.js';

export interface DiffViewProps {
  snapshot: DiffSnapshot;
  layout?: DiffLayout;
  wordWrap?: boolean;
  maxLines?: number;
}

export function DiffView(props: DiffViewProps): React.JSX.Element {
  const { columns, rows } = useTerminalSize();
  const layout = props.layout ?? 'auto';
  const wordWrap = props.wordWrap ?? true;
  const rendered = React.useMemo(
    () =>
      renderDiffLines(props.snapshot, {
        width: columns,
        height: rows,
        layout,
        wordWrap,
        maxLines: props.maxLines,
      }),
    [props.snapshot, columns, rows, layout, wordWrap, props.maxLines],
  );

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
