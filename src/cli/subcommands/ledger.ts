/**
 * `dirgha ledger <add|show|tail|search|digest>` — append-only ledger +
 * digest. The agent's memory across sessions is two files at
 * `~/.dirgha/ledger/<scope>.jsonl` + `<scope>.md`. A fresh agent reads
 * the digest, tails the JSONL, and resumes work where the previous
 * session left off.
 */

import { stdout, stderr } from 'node:process';
import {
  ledgerScope,
  appendLedger,
  readLedgerTrusted,
  searchLedgerTrusted,
  searchLedgerRankedTrusted,
  readDigestTrusted,
  writeDigest,
  filterLedgerEntriesForRead,
  filterLedgerRankedForRead,
  gateLedgerDigestForRead,
  type LedgerEntryKind,
} from '../../context/ledger.js';
import { style, defaultTheme } from '../../tui/theme.js';
import type { Subcommand } from './index.js';

const VALID_KINDS: LedgerEntryKind[] = ['goal', 'decision', 'observation', 'experiment', 'metric', 'note', 'compaction'];

const HELP = [
  'Usage:',
  '  dirgha ledger                              Tail of default scope (last 20)',
  '  dirgha ledger tail [N] [--scope <name>]    Last N entries',
  '  dirgha ledger add <kind> <text...>         Append (kind: goal|decision|observation|experiment|metric|note)',
  '  dirgha ledger show [--scope <name>]        Print full digest + tail',
  '  dirgha ledger search <query> [--exact]     Ranked search (--exact: substring match)',
  '  dirgha ledger digest <markdown...>         Rewrite the digest (replaces the .md)',
  '',
  '  Files: ~/.dirgha/ledger/<scope>.{jsonl,md}',
].join('\n');

/**
 * `--exact` is a search switch, not a query word: pull it out of the query
 * (and let a bare `--` end option parsing so `--exact` can be searched for).
 */
export function splitLedgerSearch(rest: string[]): { query: string; exact: boolean } {
  const words: string[] = [];
  let exact = false;
  let literal = false;
  for (const arg of rest.slice(1)) {
    if (!literal && arg === '--') { literal = true; continue; }
    if (!literal && arg === '--exact') { exact = true; continue; }
    words.push(arg);
  }
  return { query: words.join(' '), exact };
}

function pickScope(argv: string[]): { scope: string; rest: string[] } {
  const i = argv.indexOf('--scope');
  if (i < 0 || i + 1 >= argv.length) return { scope: 'default', rest: argv };
  const name = argv[i + 1];
  const rest = [...argv.slice(0, i), ...argv.slice(i + 2)];
  return { scope: name, rest };
}

export const ledgerSubcommand: Subcommand = {
  name: 'ledger',
  description: 'Append-only ledger + digest (cross-session memory)',
  async run(argv): Promise<number> {
    const { scope: scopeName, rest } = pickScope(argv);
    const scope = ledgerScope(scopeName);
    const op = rest[0] ?? 'tail';

    if (op === 'help' || op === '-h' || op === '--help') {
      stdout.write(HELP + '\n');
      return 0;
    }

    if (op === 'tail' || (op === 'tail' && rest.length === 1) || (rest.length === 0)) {
      const limit = rest[1] ? Number.parseInt(rest[1], 10) : 20;
      const entries = await readLedgerTrusted(scope, limit);
      if (entries.length === 0) {
        stdout.write(style(defaultTheme.muted, `(scope ${scopeName} is empty — add with: dirgha ledger add note "...")\n`));
        return 0;
      }
      const readable = filterLedgerEntriesForRead(entries, 'ledger tail');
      if (readable.length === 0) {
        stdout.write(style(defaultTheme.muted, '(all entries withheld by content gate)\n'));
        return 0;
      }
      stdout.write(style(defaultTheme.accent, `\nLedger ${scopeName} — last ${readable.length}\n\n`));
      for (const e of readable) {
        stdout.write(`  ${style(defaultTheme.muted, e.ts)}  ${style(defaultTheme.accent, e.kind.padEnd(11))}  ${e.text}\n`);
      }
      stdout.write('\n');
      return 0;
    }

    if (op === 'add') {
      const kind = rest[1] as LedgerEntryKind;
      if (!VALID_KINDS.includes(kind)) { stderr.write(`Bad kind. Must be one of: ${VALID_KINDS.join(', ')}\n`); return 2; }
      const text = rest.slice(2).join(' ').trim();
      if (!text) { stderr.write('Missing text.\n' + HELP + '\n'); return 2; }
      await appendLedger(scope, { kind, text });
      stdout.write(style(defaultTheme.success, `✓ appended ${kind} to ${scopeName}\n`));
      return 0;
    }

    if (op === 'search') {
      // Default: TF-IDF cosine ranking. Pass `--exact` for old substring search.
      const { query: q, exact } = splitLedgerSearch(rest);
      if (!q) { stderr.write('Missing query.\n' + HELP + '\n'); return 2; }
      if (exact) {
        const hits = await searchLedgerTrusted(scope, q);
        if (hits.length === 0) { stdout.write(`No entries match "${q}" in scope ${scopeName}.\n`); return 0; }
        const readable = filterLedgerEntriesForRead(hits, 'ledger search');
        if (readable.length === 0) { stdout.write('(all matching entries withheld by content gate)\n'); return 0; }
        for (const e of readable) stdout.write(`  ${e.ts}  ${e.kind}  ${e.text}\n`);
      } else {
        const ranked = await searchLedgerRankedTrusted(scope, q, { topK: 10 });
        if (ranked.length === 0) { stdout.write(`No entries match "${q}" in scope ${scopeName}.\n`); return 0; }
        const readable = filterLedgerRankedForRead(ranked, 'ledger search');
        if (readable.length === 0) { stdout.write('(all matching entries withheld by content gate)\n'); return 0; }
        for (const r of readable) stdout.write(`  ${r.score.toFixed(2)}  ${r.ts}  ${r.kind}  ${r.text}\n`);
      }
      return 0;
    }

    if (op === 'show') {
      const digest = await gateLedgerDigestForRead(await readDigestTrusted(scope), 'ledger digest');
      const entries = await readLedgerTrusted(scope, 30);
      const readable = filterLedgerEntriesForRead(entries, 'ledger tail');
      stdout.write(style(defaultTheme.accent, `\nLedger ${scopeName}\n\n`));
      stdout.write(style(defaultTheme.userPrompt, '## digest\n\n'));
      if (digest === null) {
        stdout.write(style(defaultTheme.muted, '(digest withheld by content gate)\n'));
      } else {
        stdout.write(digest.trim() || style(defaultTheme.muted, '(no digest yet — write one with: dirgha ledger digest "...")\n'));
      }
      stdout.write(style(defaultTheme.userPrompt, '\n\n## recent entries\n\n'));
      if (readable.length === 0) {
        stdout.write(style(defaultTheme.muted, entries.length > 0 ? '(all entries withheld by content gate)\n' : '(none)\n'));
      } else {
        for (const e of readable) stdout.write(`  ${e.ts}  ${e.kind}  ${e.text}\n`);
      }
      stdout.write('\n');
      return 0;
    }

    if (op === 'digest') {
      const md = rest.slice(1).join(' ').trim();
      if (!md) { stderr.write('Missing markdown.\n' + HELP + '\n'); return 2; }
      await writeDigest(scope, md);
      stdout.write(style(defaultTheme.success, `✓ digest rewritten for ${scopeName}\n`));
      return 0;
    }

    stderr.write(`Unknown subcommand "${op}".\n${HELP}\n`);
    return 2;
  },
};
