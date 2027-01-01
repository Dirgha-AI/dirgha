/**
 * Session sidebar: a modal pane listing saved sessions so the user can
 * switch session from inside the TUI without leaving it (T-14).
 *
 * Interaction grammar matches the other pickers: arrow keys / j k move the
 * cursor, Enter opens the highlighted session in a tab, Esc or q closes the
 * pane, digits 1-9 jump straight to a row.
 */

import * as React from "react";
import { Box, Text, useInput, useStdout } from "ink";
import { useTheme } from "../theme-context.js";
import type { SessionSummary } from "../../../context/session.js";

export interface SessionSidebarProps {
  sessions: SessionSummary[];
  activeSessionId?: string;
  onPick: (session: SessionSummary) => void;
  onCancel: () => void;
}

export function sessionSidebarRow(summary: SessionSummary): string {
  const title = summary.title?.trim() ? summary.title.trim() : "(unnamed)";
  const updated = summary.updatedAt.slice(0, 16).replace("T", " ");
  return `${title}  ${summary.id.slice(0, 8)}  ${updated}`;
}

export function SessionSidebar(props: SessionSidebarProps): React.JSX.Element {
  const { stdout } = useStdout();
  const palette = useTheme();
  const cols = stdout?.columns ?? 80;
  const width = Math.min(cols - 4, 64);
  const sessions = props.sessions;
  const [cursor, setCursor] = React.useState(() => {
    const active = props.activeSessionId
      ? sessions.findIndex((s) => s.id === props.activeSessionId)
      : -1;
    return active >= 0 ? active : 0;
  });

  useInput((ch, key) => {
    if (key.escape || ch === "q") {
      props.onCancel();
      return;
    }
    if (sessions.length === 0) return;
    if (key.upArrow || ch === "k") {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.downArrow || ch === "j") {
      setCursor((c) => Math.min(sessions.length - 1, c + 1));
      return;
    }
    if (key.return) {
      const picked = sessions[cursor];
      if (picked) props.onPick(picked);
      return;
    }
    if (ch && /^[1-9]$/.test(ch)) {
      const picked = sessions[Number(ch) - 1];
      if (picked) props.onPick(picked);
    }
  }, { isActive: true });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.accent}
      paddingX={1}
      width={width}
    >
      <Box justifyContent="space-between">
        <Text bold color={palette.accent}>Sessions</Text>
        <Text dimColor>Enter open · Esc close</Text>
      </Box>
      {sessions.length === 0 ? (
        <Text dimColor>(no saved sessions)</Text>
      ) : (
        sessions.map((summary, index) => {
          const selected = index === cursor;
          const isActive = summary.id === props.activeSessionId;
          return (
            <Box key={summary.id} justifyContent="space-between">
              <Text color={selected ? palette.accent : palette.text.primary} bold={selected}>
                {selected ? ">" : " "} {isActive ? "*" : " "} {sessionSidebarRow(summary)}
              </Text>
            </Box>
          );
        })
      )}
    </Box>
  );
}
