/**
 * Full-width modal overlay showing every available slash command plus
 * the TUI keyboard shortcuts.
 *
 * The command list is supplied as props so the caller decides whether
 * to feed it the built-in catalogue, the live `SlashRegistry.names()`
 * output, or a test-only stub. Shortcuts live here (they're TUI state,
 * not slash state).
 *
 * Navigation: type-to-filter, arrow keys or j/k to scroll, Esc / q to
 * close. Pure presentational; the parent owns visibility.
 */

import * as React from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import { useTheme } from '../theme-context.js';

export interface HelpSlashCommand {
  name: string;
  description: string;
  aliases?: string[];
  group?: string;
}

export interface HelpOverlayProps {
  slashCommands: HelpSlashCommand[];
  onClose: () => void;
}

/**
 * TUI keyboard shortcuts, kept in sync with the `useInput` handlers in
 * App.tsx, InputBox.tsx, use-transcript-scroll.ts, ApprovalPrompt.tsx,
 * ModelSwitchPrompt.tsx and the overlay pickers. Exported so tests can
 * assert the overlay renders every entry.
 */
export const KEYBOARD_SHORTCUTS: ReadonlyArray<{ key: string; desc: string }> = [
  { key: 'Enter',         desc: 'submit prompt' },
  { key: 'Ctrl+C',        desc: 'clear draft · ×2 exit · abort turn' },
  { key: 'Ctrl+M',        desc: 'model picker' },
  { key: 'Ctrl+X A',      desc: 'agent picker' },
  { key: 'Shift+Tab',     desc: 'cycle active agent' },
  { key: 'Ctrl+H',        desc: 'this help' },
  { key: '?',             desc: 'help (when input empty)' },
  { key: 'Ctrl+U',        desc: 'self-upgrade' },
  { key: 'Ctrl+Y',        desc: 'toggle yolo mode' },
  { key: 'Ctrl+T',        desc: 'toggle steer / queue' },
  { key: 'Ctrl+B',        desc: 'session sidebar' },
  { key: 'Ctrl+E',        desc: 'expand / collapse pasted block' },
  { key: 'Alt+M',         desc: 'toggle render metrics' },
  { key: 'Alt+↑/↓',       desc: 'reorder queued message' },
  { key: '↑ / ↓',         desc: 'prompt history · edit queued (busy)' },
  { key: 'Tab / ⇧Tab',    desc: 'complete @file / slash · cycle suggestions' },
  { key: 'PgUp / PgDn',   desc: 'scroll transcript (Ctrl+ while typing)' },
  { key: 'End',           desc: 'jump to latest (Ctrl+End while typing)' },
  { key: 'Esc',           desc: 'close overlay · abort · clear · vim NORMAL' },
  { key: 'i',             desc: 'vim INSERT mode' },
  { key: 'y / a / n / d', desc: 'approval: once/session · deny once/all' },
  { key: 'y / n / p',     desc: 'model failover: accept · reject · picker' },
  { key: 'Model picker',  desc: '↑↓ / Ctrl+P,N · 1-9 · Enter · Esc' },
  { key: 'Theme/sandbox', desc: '↑↓ or j/k · Enter · Esc/q' },
];

function inferGroup(name: string): string {
  if (['help', 'exit', 'quit', 'clear', 'upgrade'].includes(name)) return 'navigation';
  if (['login', 'logout', 'keys', 'account', 'setup'].includes(name)) return 'auth';
  if (['session', 'resume', 'history', 'compact', 'memory'].includes(name)) return 'session';
  if (['fleet', 'mode'].includes(name)) return 'fleet';
  if (['model', 'models', 'theme', 'config', 'status', 'init'].includes(name)) return 'config';
  if (['skills', 'cost', 'diff'].includes(name)) return 'tools';
  return 'other';
}

const GROUP_ORDER: ReadonlyArray<string> = [
  'navigation',
  'auth',
  'session',
  'config',
  'fleet',
  'tools',
  'other',
];

const GROUP_TITLES: Record<string, string> = {
  navigation: 'Navigation',
  auth: 'Auth & Keys',
  session: 'Session & Memory',
  config: 'Model & Config',
  fleet: 'Fleet & Modes',
  tools: 'Tools & Skills',
  other: 'Other',
};

export function HelpOverlay(props: HelpOverlayProps): React.JSX.Element {
  const { stdout } = useStdout();
  const palette = useTheme();
  const cols = stdout?.columns ?? 80;
  const rows = stdout?.rows ?? 24;
  const width = Math.max(40, cols - 2);
  const [filter, setFilter] = React.useState('');
  const [scroll, setScroll] = React.useState(0);

  useInput((input, key) => {
    if (key.escape || input === 'q') { props.onClose(); return; }
    if (key.backspace || key.delete) {
      setFilter(f => f.slice(0, -1));
      setScroll(0);
      return;
    }
    if (key.downArrow || input === 'j') { setScroll(s => s + 1); return; }
    if (key.upArrow   || input === 'k') { setScroll(s => Math.max(0, s - 1)); return; }
    if (key.pageDown) { setScroll(s => s + 10); return; }
    if (key.pageUp)   { setScroll(s => Math.max(0, s - 10)); return; }
    if (!key.ctrl && !key.meta && input && input.length === 1 && input >= ' ') {
      setFilter(f => f + input);
      setScroll(0);
    }
  });

  const q = filter.trim().toLowerCase();
  const filtered = props.slashCommands.filter(c =>
    q === '' || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q),
  );

  const byGroup = new Map<string, HelpSlashCommand[]>();
  for (const c of filtered) {
    const g = c.group ?? inferGroup(c.name);
    const list = byGroup.get(g) ?? [];
    list.push(c);
    byGroup.set(g, list);
  }

  const lines: React.ReactNode[] = [];
  for (const group of GROUP_ORDER) {
    const cmds = byGroup.get(group);
    if (!cmds || cmds.length === 0) continue;
    cmds.sort((a, b) => a.name.localeCompare(b.name));
    lines.push(
      <Box key={`h-${group}`} marginTop={1}>
        <Text color={palette.accent} bold>{GROUP_TITLES[group] ?? group}</Text>
      </Box>,
    );
    for (const c of cmds) {
      lines.push(
        <Box key={`c-${c.name}`} gap={2}>
          <Text color={palette.brand}>/{c.name.padEnd(14)}</Text>
          <Text color={palette.textMuted}>{c.description}</Text>
        </Box>,
      );
    }
  }

  // Shortcut block always visible — append after command lines.
  lines.push(
    <Box key="kb-h" marginTop={1}>
      <Text color={palette.accent} bold>Keyboard</Text>
    </Box>,
  );
  for (const kb of KEYBOARD_SHORTCUTS) {
    lines.push(
      <Box key={`kb-${kb.key}`} gap={2}>
        <Text color={palette.accent}>{kb.key.padEnd(14)}</Text>
        <Text color={palette.textMuted}>{kb.desc}</Text>
      </Box>,
    );
  }

  const maxVisible = Math.max(5, rows - 10);
  const visible = lines.slice(scroll, scroll + maxVisible);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.accent}
      paddingX={1}
      width={width}
    >
      <Box gap={1} justifyContent="space-between">
        <Box gap={1}>
          <Text color={palette.accent} bold>help</Text>
          <Text color={palette.textMuted} dimColor>
            {filtered.length} command{filtered.length === 1 ? '' : 's'}
            {filter !== '' ? ` · filter: "${filter}"` : ''}
          </Text>
        </Box>
        <Text color={palette.textMuted} dimColor>type to filter · ↑↓ · esc</Text>
      </Box>

      {visible.length === 0
        ? <Text color={palette.textMuted} dimColor>No commands match "{filter}"</Text>
        : <>{visible}</>
      }

      {lines.length > maxVisible && (
        <Box marginTop={1}>
          <Text color={palette.textMuted} dimColor>
            {scroll + maxVisible < lines.length
              ? `↓ ${lines.length - scroll - maxVisible} more below`
              : '· end ·'}
          </Text>
        </Box>
      )}
    </Box>
  );
}
