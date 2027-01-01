/**
 * Terminal pane: a small in-TUI shell that runs commands in a PTY and shows
 * the output, opened from the prompt with `/terminal`.
 *
 * The command goes through the same `runBangCommand` path as the `!` shell
 * escape (`src/cli/bang-shell.ts`), so it lands in the shell history too.
 * Type a command and press Enter; Esc closes the pane.
 */

import * as React from "react";
import { Box, Text, useInput, useStdout } from "ink";
import { useTheme } from "../theme-context.js";
import { runBangCommand } from "../../../cli/bang-shell.js";

export interface TerminalPaneProps {
  cwd: string;
  onClose: () => void;
  /** Test seam: run the command instead of spawning a shell. */
  run?: (command: string, cwd: string) => Promise<{ output: string; exitCode: number | null }>;
}

export interface TerminalEntry {
  command: string;
  output: string;
  exitCode: number | null;
}

/** One rendered block for a command: the prompt line, the output, and a non-zero exit note. */
export function formatTerminalEntry(entry: TerminalEntry): string {
  const output = entry.output.trimEnd();
  const exitNote =
    entry.exitCode !== null && entry.exitCode !== 0 ? `\n(exit ${entry.exitCode})` : "";
  return `$ ${entry.command}\n${output.length > 0 ? output : "(no output)"}${exitNote}`;
}

export function TerminalPane(props: TerminalPaneProps): React.JSX.Element {
  const { stdout } = useStdout();
  const palette = useTheme();
  const cols = stdout?.columns ?? 80;
  const width = Math.max(40, cols - 2);
  const [entries, setEntries] = React.useState<TerminalEntry[]>([]);
  const [buffer, setBuffer] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const submit = (raw: string): void => {
    const command = raw.trim();
    if (command.length === 0) return;
    setBusy(true);
    const run = props.run ?? ((cmd: string, cwd: string) => runBangCommand(cmd, { cwd }));
    void run(command, props.cwd)
      .then((result) => {
        setEntries((prev) => [...prev, { command, output: result.output, exitCode: result.exitCode }]);
      })
      .catch((err: unknown) => {
        setEntries((prev) => [
          ...prev,
          { command, output: `error: ${err instanceof Error ? err.message : String(err)}`, exitCode: 1 },
        ]);
      })
      .finally(() => setBusy(false));
  };

  useInput((input, key) => {
    if (key.escape) {
      props.onClose();
      return;
    }
    if (busy) return;
    if (key.return) {
      submit(buffer);
      setBuffer("");
      return;
    }
    if (key.backspace || key.delete) {
      setBuffer((b) => b.slice(0, -1));
      return;
    }
    if (!key.ctrl && !key.meta) {
      // A paste or a batched PTY write arrives as one multi-character chunk;
      // accept the whole printable run instead of only single keystrokes.
      const printable = input.replace(/[\u0000-\u001f\u007f]/g, "");
      if (printable.length > 0) setBuffer((b) => b + printable);
    }
  });

  const visible = entries.slice(-6);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.accent}
      width={width}
      paddingX={1}
    >
      <Text bold>Terminal — {props.cwd}</Text>
      {visible.length === 0 && <Text dimColor>Type a command and press Enter. Esc closes.</Text>}
      {visible.map((entry, index) => (
        <Text key={`${entry.command}-${index}`}>{formatTerminalEntry(entry)}</Text>
      ))}
      <Text color={palette.accent}>{busy ? "…" : "› "}{buffer}</Text>
    </Box>
  );
}
