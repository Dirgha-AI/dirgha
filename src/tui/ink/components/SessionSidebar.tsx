/**
 * Session sidebar (T-14): the saved sessions of this workspace as a list,
 * with the active one marked.
 *
 * Same interaction grammar as the other pickers: arrow keys (or j/k) move
 * the cursor, Enter opens the highlighted session in a tab, Esc / `q`
 * closes the sidebar.
 */

import * as React from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import type { SessionSummary } from '../../../context/session.js';
import { useTheme } from '../theme-context.js';

export interface SessionSidebarProps {
  sessions: readonly SessionSummary[];
  activeId: string;
  loading?: boolean;
  onOpen: (id: string) => void;
  onCancel: () => void;
}

const MAX_ROWS = 12;

/** Compact age label: `now`, `12m`, `3h`, `2d`. */
export function sessionAge(updatedAt: string, now: Date = new Date()): string {
  const at = Date.parse(updatedAt);
  if (!Number.isFinite(at)) return '?';
  const minutes = Math.max(0, Math.floor((now.getTime() - at) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function SessionSidebar(props: SessionSidebarProps): React.JSX.Element {
  const { stdout } = useStdout();
  const palette = useTheme();
  const cols = stdout?.columns ?? 80;
  const width = Math.min(Math.max(40, Math.floor(cols / 3)), 48);

  const sessions = props.sessions;
  const activeIndex = sessions.findIndex((s) => s.id === props.activeId);
  const [cursor, setCursor] = React.useState(activeIndex >= 0 ? activeIndex : 0);

  useInput((ch, key) => {
    if (key.escape || ch === 'q') { props.onCancel(); return; }
    if (sessions.length === 0) return;
    if (key.upArrow || ch === 'k') { setCursor(c => Math.max(0, c - 1)); return; }
    if (key.downArrow || ch === 'j') { setCursor(c => Math.min(sessions.length - 1, c + 1)); return; }
    if (key.return) {
      const picked = sessions[cursor];
      if (picked) props.onOpen(picked.id);
    }
  }, { isActive: true });

  const start = Math.max(0, Math.min(cursor - MAX_ROWS + 1, sessions.length - MAX_ROWS));
  const visible = sessions.slice(start, start + MAX_ROWS);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.accent}
      paddingX={1}
      width={width}
    >
      <Box justifyContent="space-between">
        <Text color={palette.accent} bold>sessions ({sessions.length})</Text>
        <Text color={palette.textMuted} dimColor>↑↓ enter · esc</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {props.loading === true && sessions.length === 0 ? (
          <Text color={palette.textMuted}>loading…</Text>
        ) : null}
        {props.loading !== true && sessions.length === 0 ? (
          <Text color={palette.textMuted}>no saved sessions yet</Text>
        ) : null}
        {visible.map((session, offset) => {
          const index = start + offset;
          const isCursor = index === cursor;
          const isActive = session.id === props.activeId;
          const label = session.title?.trim() ? session.title.trim() : session.id.slice(0, 8);
          return (
            <Text key={session.id} color={isCursor ? palette.accent : undefined}>
              {isCursor ? '>' : ' '} {isActive ? '•' : ' '} {label}
              <Text color={palette.textMuted} dimColor>
                {'  '}{session.messageCount} msg{'  '}{sessionAge(session.updatedAt)}
              </Text>
            </Text>
          );
        })}
      </Box>
    </Box>
  );
}
