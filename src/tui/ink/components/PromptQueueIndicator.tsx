/**
 * Renders the pending prompt queue above the InputBox.
 *
 * While a turn is running the user can keep typing — submissions land in
 * App's `promptQueue` state and either drain FIFO when the active turn
 * finishes or, in steer mode, are injected at the next step boundary.
 * Showing the queue makes that contract visible: the user sees that their
 * messages are *not* lost and *not* interleaved.
 *
 * Compact by design: max 3 lines (older items collapse into "+N more").
 * Renders nothing when the queue is empty.
 */

import * as React from 'react';
import { Box, Text } from 'ink';
import { useTheme } from '../theme-context.js';
import { formatQueueItem, type QueuedPrompt } from '../../prompt-queue.js';

interface Props {
  queued: readonly QueuedPrompt[];
}

const MAX_VISIBLE = 3;

export function PromptQueueIndicator(props: Props): React.JSX.Element | null {
  const palette = useTheme();
  if (props.queued.length === 0) return null;

  const visible = props.queued.slice(0, MAX_VISIBLE);
  const overflow = Math.max(0, props.queued.length - MAX_VISIBLE);
  const steerCount = props.queued.filter((q) => q.mode === 'steer').length;

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text color={palette.textMuted}>
        queued ({props.queued.length}
        {steerCount > 0 ? `, ${steerCount} steer` : ''}) — runs after current turn ·
        ↑ edit last · Ctrl+T steer
      </Text>
      {visible.map((item, i) => (
        <Text key={item.id} color={palette.textMuted}>
          {'  '}
          {formatQueueItem(item, i)}
        </Text>
      ))}
      {overflow > 0 && (
        <Text color={palette.textMuted} dimColor>
          {'  '}+{overflow} more · /queue for controls
        </Text>
      )}
    </Box>
  );
}
