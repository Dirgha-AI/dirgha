/**
 * `dirgha import-session <path>` — load a session JSON or JSONL into the store.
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
import { createSessionStore, type SessionEntry } from '../../context/session.js';
import { importSessionJsonl } from '../../observability/session-export.js';
import type { Message } from '../../kernel/types.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { runImportAgent } from './import-agent.js';
import { runImportConfig } from './import-config.js';
import type { Subcommand } from './index.js';

interface NativeExport {
  id?: string;
  entries?: SessionEntry[];
  messages?: Message[];
}

function isEntry(value: unknown): value is SessionEntry {
  return !!value && typeof value === 'object' && typeof (value as { type: unknown }).type === 'string';
}

function parse(raw: unknown): { entries: SessionEntry[] } {
  if (Array.isArray(raw)) {
    // Legacy: bare message array.
    const entries: SessionEntry[] = [];
    const ts = new Date().toISOString();
    for (const message of raw as Message[]) {
      if (message && typeof message === 'object' && 'role' in message && 'content' in message) {
        entries.push({ type: 'message', ts, message });
      }
    }
    return { entries };
  }
  const obj = raw as NativeExport;
  if (Array.isArray(obj.entries) && obj.entries.every(isEntry)) {
    return { entries: obj.entries };
  }
  if (Array.isArray(obj.messages)) {
    const ts = new Date().toISOString();
    const entries: SessionEntry[] = obj.messages.map(m => ({ type: 'message', ts, message: m }));
    return { entries };
  }
  return { entries: [] };
}

export const importSessionSubcommand: Subcommand = {
  name: 'import-session',
  aliases: ['import'],
  description: 'Load a session JSON or JSONL file, or an on-disk agent-CLI session (--from)',
  async run(argv, ctx): Promise<number> {
    if (argv[0] === 'config') return runImportConfig(argv.slice(1), ctx);
    if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
      stdout.write('usage: dirgha import-session <path> [--from claude-code|codex|opencode] [--max-bytes <n>]\n       dirgha import config [--from=<agents|all>] [--apply] [--force] [--json]\n');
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

    let entries: SessionEntry[];
    try {
      entries = parse(JSON.parse(text) as unknown).entries;
    } catch {
      // Not a single JSON document: try the JSONL export format
      // (one session entry per line).
      try {
        entries = importSessionJsonl(text);
      } catch (err) {
        stderr.write(`cannot parse ${path}: ${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }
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
