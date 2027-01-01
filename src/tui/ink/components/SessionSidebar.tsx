/** SessionSidebar: the TUI list of open session tabs with the active one marked. */

import * as React from "react";
import { Box, Text } from "ink";
import type { SessionTab } from "../../session-tabs.js";

export interface SessionSidebarProps {
  tabs: readonly SessionTab[];
  activeId: string | null;
}

export function SessionSidebar({ tabs, activeId }: SessionSidebarProps) {
  if (tabs.length === 0) return null;
  return (
    <Box flexDirection="column" borderStyle="round" paddingX={1}>
      <Text bold>Sessions ({tabs.length})</Text>
      {tabs.map((tab) => (
        <Text key={tab.id} dimColor={tab.id !== activeId}>
          {tab.id === activeId ? "▸ " : "  "}
          {tab.name}
        </Text>
      ))}
    </Box>
  );
}
