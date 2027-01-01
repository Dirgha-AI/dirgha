/**
 * Agent picker: a modal list of primary agents (built-in `build`/`plan` and
 * any custom primary definition) opened with the leader chord `Ctrl+X A`.
 *
 * Grammar matches the other pickers: ↑/↓ or j/k move, Enter picks, 1-9 jumps
 * to a row, Esc or q closes. Shift+Tab in the main app cycles the same list.
 */

import * as React from "react";
import { Box, Text, useInput, useStdout } from "ink";
import { useTheme } from "../theme-context.js";
import { activeAgentChoice, type AgentChoice } from "../../agent-picker.js";

export interface AgentPickerProps {
  choices: readonly AgentChoice[];
  activeAgent: string | null;
  onPick: (name: string) => void;
  onCancel: () => void;
}

export function agentPickerRow(choice: AgentChoice): string {
  const tag = choice.source === "custom" ? " (custom)" : "";
  return `${choice.name}${tag} — ${choice.description}`;
}

export function AgentPicker(props: AgentPickerProps): React.JSX.Element {
  const { stdout } = useStdout();
  const palette = useTheme();
  const cols = stdout?.columns ?? 80;
  const width = Math.min(cols - 4, 64);
  const choices = props.choices;
  const [cursor, setCursor] = React.useState(() => {
    const active = activeAgentChoice(props.activeAgent, choices);
    const index = active ? choices.findIndex((c) => c.name === active.name) : -1;
    return index >= 0 ? index : 0;
  });

  useInput((ch, key) => {
    if (key.escape || ch === "q") {
      props.onCancel();
      return;
    }
    if (choices.length === 0) return;
    if (key.upArrow || ch === "k") {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.downArrow || ch === "j") {
      setCursor((c) => Math.min(choices.length - 1, c + 1));
      return;
    }
    if (key.return) {
      const picked = choices[cursor];
      if (picked) props.onPick(picked.name);
      return;
    }
    if (ch && /^[1-9]$/.test(ch)) {
      const picked = choices[Number(ch) - 1];
      if (picked) props.onPick(picked.name);
    }
  });

  const active = activeAgentChoice(props.activeAgent, choices);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={palette.accent} paddingX={1} width={width}>
      <Box justifyContent="space-between">
        <Text bold color={palette.accent}>Agents</Text>
        <Text dimColor>Enter pick · Esc close · Shift+Tab cycles</Text>
      </Box>
      {choices.length === 0 ? (
        <Text dimColor>(no agents available)</Text>
      ) : (
        choices.map((choice, index) => {
          const selected = index === cursor;
          const isActive = active?.name === choice.name;
          return (
            <Box key={choice.name} justifyContent="space-between">
              <Text color={selected ? palette.accent : palette.text.primary} bold={selected}>
                {selected ? ">" : " "} {isActive ? "*" : " "} {agentPickerRow(choice)}
              </Text>
            </Box>
          );
        })
      )}
    </Box>
  );
}
