/**
 * `dirgha import --from claude|codex|opencode` — turn a session another agent
 * already wrote on this machine into a Dirgha imported-thread document.
 *
 * Deliberate limits: it reads only the named session store, writes only the
 * `--out` file, never prints a transcript unless `--out -` asks for one, and
 * never touches the source. Its output is byte-deterministic, so importing the
 * same session twice produces the same file and the same thread id.
 */

import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { stderr, stdout } from 'node:process';
import {
  AGENT_STORES,
  discoverSessions,
  importSession,
  renderImportedThread,
  type ImportAgent,
} from '../../import/index.js';
import type { Subcommand } from './index.js';

const AGENTS: readonly ImportAgent[] = ['claude-code', 'codex', 'opencode'];

/** `claude` and `claude-code` both name Claude Code; `opencode` keeps its own name. */
function normaliseAgent(value: string): ImportAgent | null {
  const key = value.trim().toLowerCase();
  if (key === 'claude' || key === 'claude-code' || key === 'claude_code') return 'claude-code';
  if (key === 'codex') return 'codex';
  if (key === 'opencode' || key === 'open-code') return 'opencode';
  return null;
}

export interface ImportFlags {
  from: ImportAgent;
  path?: string;
  session?: string;
  out?: string;
  list: boolean;
  maxBytes?: number;
}

export function parseImportFlags(argv: string[]): ImportFlags | { error: string } {
  let from: ImportAgent | null = null;
  let path: string | undefined;
  let session: string | undefined;
  let out: string | undefined;
  let list = false;
  let maxBytes: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = (): string | undefined => (arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++index]);
    if (arg === '--from' || arg.startsWith('--from=')) {
      const raw = value();
      if (!raw) return { error: '--from needs an agent: claude, codex or opencode' };
      from = normaliseAgent(raw);
      if (!from) return { error: `unknown agent "${raw}"; expected claude, codex or opencode` };
    } else if (arg === '--path' || arg.startsWith('--path=')) {
      path = value();
    } else if (arg === '--session' || arg.startsWith('--session=')) {
      session = value();
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      out = value();
    } else if (arg === '--list') {
      list = true;
    } else if (arg === '--max-bytes' || arg.startsWith('--max-bytes=')) {
      const raw = value();
      const parsed = raw ? Number(raw) : NaN;
      if (!Number.isFinite(parsed) || parsed <= 0) return { error: '--max-bytes needs a positive byte count' };
      maxBytes = parsed;
    } else {
      return { error: `unknown option "${arg}"` };
    }
  }

  if (!from) return { error: '--from is required: claude, codex or opencode' };
  return { from, path, session, out, list, maxBytes };
}

function usage(): string {
  return [
    'usage: dirgha import --from <claude|codex|opencode> [options]',
    '',
    '  --from <agent>     session store to read: claude, codex or opencode',
    '  --path <path>      session file or store directory (default: the agent\'s store)',
    '  --session <id>     one session by id (default: the newest)',
    '  --out <file|->     write the imported-thread JSON here; - prints it',
    '  --list             list importable sessions and exit',
    '  --max-bytes <n>    refuse a session larger than n bytes',
    '',
    `  stores: claude-code ${AGENT_STORES['claude-code']()}`,
    `          codex       ${AGENT_STORES.codex()}`,
    `          opencode    ${AGENT_STORES.opencode()}`,
    '',
  ].join('\n');
}

export async function runImportAgent(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    stdout.write(usage());
    return 0;
  }
  const flags = parseImportFlags(argv);
  if ('error' in flags) {
    stderr.write(`${flags.error}\n\n${usage()}`);
    return 2;
  }

  try {
    if (flags.list) {
      const sessions = discoverSessions(flags.from, flags.path);
      if (sessions.length === 0) {
        stdout.write(`no ${flags.from} sessions found under ${flags.path ?? AGENT_STORES[flags.from]()}\n`);
        return 1;
      }
      stdout.write(`${sessions.length} ${flags.from} session(s), newest first:\n`);
      for (const session of sessions) {
        const when = session.updatedAt ?? 'unknown';
        const size = session.bytes ? ` ${(session.bytes / 1024).toFixed(0)} KiB` : '';
        stdout.write(`  ${session.sessionId}  ${when}${size}\n    ${session.path}\n`);
      }
      return 0;
    }

    const thread = importSession({ agent: flags.from, path: flags.path, session: flags.session, maxBytes: flags.maxBytes });
    const body = renderImportedThread(thread);

    if (flags.out === '-') {
      stdout.write(body);
      return 0;
    }

    const outPath = flags.out
      ? resolve(flags.out)
      : resolve(`dirgha-import-${flags.from}-${thread.id.slice(4, 12)}.json`);
    mkdirSync(dirname(outPath), { recursive: true });
    const unchanged = existsSync(outPath) && readFileSync(outPath, 'utf8') === body;
    writeFileSync(outPath, body, 'utf8');

    stdout.write(
      [
        `${unchanged ? 'unchanged' : 'imported'} ${thread.id}`,
        `  source   ${thread.source.agent} ${thread.source.sessionId}`,
        `  title    ${thread.source.title ?? '(none)'}`,
        `  messages ${thread.stats.messages}, tool calls ${thread.stats.toolCalls}, ${thread.stats.characters} chars`,
        `  unsupported ${thread.stats.unsupportedRecords} record(s) recorded in the document`,
        `  wrote    ${outPath}${unchanged ? ' (already identical)' : ''}`,
        '',
      ].join('\n'),
    );
    return 0;
  } catch (err) {
    stderr.write(`import failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

export const importAgentHelp = usage;
export const supportedImportAgents = AGENTS;
