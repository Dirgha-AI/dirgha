/**
 * `dirgha export-session <id> [path]` — dump a session to a JSON file.
 *
 * Reads the JSONL log for `<id>` from `~/.dirgha/sessions/`, reassembles
 * it into a single JSON document with `{ id, entries, messages }`, and
 * writes it to `path`. A path of `-` streams to stdout. The export is
 * lossless enough that `dirgha import-session` can round-trip it.
 */

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { stdout, stderr } from 'node:process';
import { createSessionStore, type SessionEntry } from '../../context/session.js';
import {
  exportSessionHtml,
  exportSessionJsonl,
  redactValue,
} from '../../observability/session-export.js';
import { style, defaultTheme } from '../../tui/theme.js';
import type { Subcommand } from './index.js';
import type { Message } from '../../kernel/types.js';

const USAGE =
  'usage: dirgha export-session <id> [path|-] [--format json|jsonl|html] [--no-redact]\n';

export const exportSessionSubcommand: Subcommand = {
  name: 'export-session',
  aliases: ['export'],
  description: 'Dump a session to JSON, JSONL or HTML (or stdout via -)',
  async run(argv, ctx): Promise<number> {
    if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
      stdout.write(USAGE);
      return 0;
    }
    const formatFlag = argv.find((a) => a.startsWith('--format='));
    const formatIdx = argv.indexOf('--format');
    const format =
      formatFlag?.slice('--format='.length) ??
      (formatIdx >= 0 ? argv[formatIdx + 1] : undefined) ??
      'json';
    if (!['json', 'jsonl', 'html'].includes(format)) {
      stderr.write(`unknown format "${format}"\n${USAGE}`);
      return 1;
    }
    const positional = argv.filter(
      (a, i) => !a.startsWith('--') && argv[i - 1] !== '--format',
    );
    const [id, pathArg] = positional;
    if (!id) {
      stderr.write(USAGE);
      return 1;
    }

    const store = createSessionStore();
    const session = await store.open(id);
    if (!session) { stderr.write(`session "${id}" not found\n`); return 1; }

    // Default export is a shared artifact: replay through the read gate.
    // `--no-redact` explicitly asks for a private, lossless archive, so it is
    // the only path that takes the raw entry stream.
    const rawExport = argv.includes('--no-redact');
    const entries: SessionEntry[] = [];
    const messages: Message[] = [];
    for await (const entry of rawExport
      ? session.replayTrusted()
      : session.replay()) {
      entries.push(entry);
      if (entry.type === 'message') messages.push(entry.message);
    }

    const exportedAt = new Date().toISOString();
    const redact = !argv.includes('--no-redact');
    const payload = {
      schema: 'dirgha.export-envelope/v1',
      source: 'dirgha',
      format: format === 'jsonl' ? 'session-jsonl' : format === 'html' ? 'session-html' : 'session-json',
      exportedAt,
      redacted: redact,
      id,
      entries,
      messages,
    };
    const serialized =
      format === 'jsonl'
        ? exportSessionJsonl(entries, { redact })
        : format === 'html'
          ? exportSessionHtml(entries, { sessionId: id, exportedAt })
          : JSON.stringify(redact ? redactValue(payload) : payload, null, 2) + '\n';

    if (!pathArg || pathArg === '-') {
      stdout.write(serialized);
      return 0;
    }

    const outPath = resolve(ctx.cwd, pathArg);
    try {
      await writeFile(outPath, serialized, 'utf8');
      stdout.write(`${style(defaultTheme.success, '✓')} wrote ${outPath} (${entries.length} entries, ${messages.length} messages)\n`);
      return 0;
    } catch (err) {
      stderr.write(`failed to write ${outPath}: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
