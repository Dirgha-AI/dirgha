/**
 * `dirgha import-session <path>` — load a session into the store.
 *
 * Accepts the native export format (`{ id, entries, messages }` from
 * `dirgha export-session`), a bare array of messages (legacy v1
 * exports), or raw JSONL (a session log or a `sessions export` bundle
 * file). Writes a fresh session file under
 * `~/.dirgha/sessions/<new-uuid>.jsonl` and prints the new id so the
 * caller can `/session load <id>` from the REPL.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stdout, stderr } from 'node:process';
import { createSessionStore } from '../../context/session.js';
import { parseSessionImportText } from '../../context/session-export.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { runImportAgent } from './import-agent.js';
import type { Subcommand } from './index.js';

export const importSessionSubcommand: Subcommand = {
  name: 'import-session',
  aliases: ['import'],
  description: 'Load a session JSON or JSONL file, or an on-disk Claude Code / Codex / OpenCode session (--from)',
  async run(argv, ctx): Promise<number> {
    if (argv.includes('--help') || argv.includes('-h')) {
      stdout.write('usage: dirgha import-session <path> [--from claude-code|codex|opencode] [--max-bytes <n>]\n');
      return 0;
    }
    if (argv.some(arg => arg === '--from' || arg.startsWith('--from='))) return runImportAgent(argv);

    const pathArg = argv[0];
    if (!pathArg) { stderr.write('usage: dirgha import-session <path>\n'); return 1; }

    const path = resolve(ctx.cwd, pathArg);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      stderr.write(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }

    const { entries } = parseSessionImportText(text);
    if (entries.length === 0) {
      stderr.write('no entries found — expected { id?, entries|messages }, a bare message array, or JSONL\n');
      return 1;
    }

    const store = createSessionStore();
    const newId = randomUUID();
    const session = await store.create(newId);
    for (const entry of entries) await session.append(entry);

    stdout.write(`${style(defaultTheme.success, '✓')} imported ${entries.length} entries as session ${newId}\n`);
    stdout.write(`  resume in REPL: /session load ${newId}\n`);
    return 0;
  },
};
