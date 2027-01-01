/**
 * `dirgha memory <list|show|search|add|remove|type>` — long-term memory
 * store at `~/.dirgha/memory/`.
 *
 * Mirrors the `/memory` slash but callable non-interactively from
 * shells and scripts. The slash version is in `cli/slash/memory.ts`;
 * both go through `context/memory.ts` so behavior is identical.
 */

import { stdout, stderr } from 'node:process';
import {
  createMemoryStore,
  filterMemoryEntriesForRead,
  gateMemoryEntryForRead,
  type MemoryType,
} from '../../context/memory.js';
import {
  MemoryWriteBlockedError,
  redactMemoryText,
  resolveMemoryPolicy,
} from '../../context/memory-policy.js';
import { loadConfig } from '../config.js';
import {
  locateProjectMemoryFile,
  readProjectMemory,
} from '../../context/project-memory.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { emitJson, fail, ok } from '../json.js';
import {
  createProjectMemoryStore,
  ProjectMemoryError,
} from '../../project/project-memory.js';
import type { Subcommand } from './index.js';
import {
  MemoryLedger,
  MemoryLedgerError,
  verifyStoredLedger,
  type MemoryScope,
  type MemorySource,
} from '../../context/memory-ledger.js';

const VALID_TYPES: MemoryType[] = ['user', 'feedback', 'project', 'reference'];

const HELP = [
  'Usage:',
  '  dirgha memory                          List memories',
  '  dirgha memory list                     Same as above',
  '  dirgha memory show <id>                Dump a single memory',
  '  dirgha memory search <query>           Full-text search',
  '  dirgha memory add <id> <description>   Add a note',
  '  dirgha memory remove <id>              Delete a memory',
  '  dirgha memory type <id> <type>         Set type (user|feedback|project|reference)',
'',
  'Project memory (.dirgha/memory/project-memory.jsonl, bounded, path-scoped):',
  '  dirgha memory project list [--path <p>] [--limit <n>] [--json]',
  '  dirgha memory project add <text...> [--path <p>] [--tag <t>] [--json]',
  '  dirgha memory project clear [--json]',
  '',
  'Project primer file (DIRGHA.md/CLAUDE.md/AGENTS.md, nearest wins):',
  '  dirgha memory project show [<path>]        Dump the project primer file',
  '  dirgha memory project path                 Print the project primer file path',
  '',
  'Explicit receipted memory ledger (append-only, hash-chained, tombstones):',
  '  dirgha memory remember <key> <text...> --actor <who> [--scope user|project] [--workspace <id>] [--source cli|turn|api|import] [--json]',
  '  dirgha memory recall [<query>] [--scope user|project] [--workspace <id>] [--actor <who>] [--limit <n>] [--json]',
  '  dirgha memory forget <key> --actor <who> --reason <why> [--scope user|project] [--workspace <id>] [--json]',
  '  dirgha memory verify [--json]              Verify the ledger hash chain offline',
].join('\n');

interface ProjectArgs {
  json: boolean;
  paths: string[];
  tags: string[];
  limit?: number;
  positionals: string[];
  error?: string;
}

export function parseProjectArgs(args: readonly string[]): ProjectArgs {
  const out: ProjectArgs = { json: false, paths: [], tags: [], positionals: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      out.positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
      if (name === 'json') {
        if (inline !== undefined) { out.error = `flag_takes_no_value: --json does not take a value`; return out; }
        out.json = true;
      } else if (name === 'path' || name === 'tag') {
        const value = inline ?? args[i + 1];
        if (value === undefined || (inline === undefined && value.startsWith('--'))) {
          out.error = `flag_requires_value: --${name}`;
          return out;
        }
        if (inline === undefined) i += 1;
        (name === 'path' ? out.paths : out.tags).push(value);
      } else if (name === 'limit') {
        const value = inline ?? args[i + 1];
        if (value === undefined || (inline === undefined && value.startsWith('--'))) {
          out.error = `flag_requires_value: --limit`;
          return out;
        }
        if (inline === undefined) i += 1;
        out.limit = Number.parseInt(value, 10);
      } else {
        out.error = `unknown_option: --${name}`;
        return out;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      out.error = `unknown_option: ${arg}`;
      return out;
    }
    out.positionals.push(arg);
  }
  return out;
}

async function runProjectMemory(args: string[], cwd: string): Promise<number> {
  const op = args[0] ?? 'list';
  if (op === 'help' || op === '-h' || op === '--help') {
    stdout.write(HELP + '\n');
    return 0;
  }
  const parsed = parseProjectArgs(args.slice(1));
  if (parsed.error) {
    stderr.write(`dirgha memory project: ${parsed.error}\n${HELP}\n`);
    return 2;
  }
  const store = createProjectMemoryStore({ cwd });
  try {
    // Project primer file (DIRGHA.md/CLAUDE.md/AGENTS.md) inspection.
    if (op === 'path') {
      const loc = locateProjectMemoryFile(cwd);
      stdout.write((loc ? loc.path : '(no project memory file)') + '\n');
      return 0;
    }
    if (op === 'show') {
      const startDir = parsed.positionals[0] ?? cwd;
      const found = await readProjectMemory(startDir);
      if (!found) {
        stdout.write('(no project memory file)\n');
        return 1;
      }
      stdout.write(`# ${found.path}\n\n${found.content.trimEnd()}\n`);
      return 0;
    }

    if (op === 'list' || op === 'read') {
      const entries = await store.read({
        path: parsed.paths[0],
        limit: parsed.limit,
      });
      if (parsed.json) {
        emitJson(ok({ entries }));
      } else if (entries.length === 0) {
        stdout.write(style(defaultTheme.muted, '(no project memory entries)\n'));
      } else {
        for (const entry of entries) {
          const scope = entry.paths.join(',');
          stdout.write(`  ${entry.id}  ${style(defaultTheme.muted, entry.createdAt)}  ${scope}\n`);
          stdout.write(`    ${entry.text}\n`);
        }
      }
      return 0;
    }

    if (op === 'add' || op === 'append') {
      const text = parsed.positionals.join(' ').trim();
      if (!text) {
        if (parsed.json) emitJson(fail('INVALID_ARGUMENT', 'missing memory text'));
        else stderr.write(`Missing memory text.\n${HELP}\n`);
        return 2;
      }
      const entry = await store.append({
        text,
        paths: parsed.paths,
        tags: parsed.tags,
      });
      if (parsed.json) emitJson(ok({ entry }));
      else stdout.write(style(defaultTheme.success, `✓ added project memory ${entry.id}\n`));
      return 0;
    }

    if (op === 'clear') {
      await store.clear();
      if (parsed.json) emitJson(ok({ cleared: true }));
      else stdout.write(style(defaultTheme.success, '✓ cleared project memory\n'));
      return 0;
    }

    const message = `unknown memory project subcommand "${op}"`;
    if (parsed.json) emitJson(fail('INVALID_ARGUMENT', message));
    else stderr.write(`${message}\n${HELP}\n`);
    return 2;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = err instanceof ProjectMemoryError ? 'INVALID_ARGUMENT' : 'INTERNAL';
    if (parsed.json) emitJson(fail(code, message));
    else stderr.write(`project memory failed: ${message}\n`);
    return 1;
  }
}

const LEDGER_VALUE_FLAGS = new Set([
  'actor',
  'scope',
  'workspace',
  'source',
  'reason',
  'limit',
]);

function parseLedgerArgs(args: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
  error?: string;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    if (name === 'json') {
      if (eq > 0) {
        const raw = arg.slice(eq + 1);
        if (raw !== 'true' && raw !== 'false') {
          return { positionals, flags, error: `--json must be true or false (got "${raw}")` };
        }
        flags.json = raw === 'true';
      } else {
        flags.json = true;
      }
    } else if (LEDGER_VALUE_FLAGS.has(name)) {
      let value: string | undefined;
      if (eq > 0) value = arg.slice(eq + 1);
      else if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) value = args[++i]!;
      if (value === undefined || value === '') {
        return { positionals, flags, error: `--${name} requires a value` };
      }
      flags[name] = value;
    } else {
      return { positionals, flags, error: `unknown option --${name}` };
    }
  }
  return { positionals, flags };
}

function ledgerFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

const LEDGER_SCOPES: readonly MemoryScope[] = ['user', 'project'];
const LEDGER_SOURCES: readonly MemorySource[] = ['cli', 'turn', 'api', 'import'];

function parseLedgerScope(
  flags: Record<string, string | boolean>,
): { scope?: MemoryScope } | { error: string } {
  const raw = ledgerFlag(flags, 'scope');
  if (raw === undefined) return {};
  if ((LEDGER_SCOPES as readonly string[]).includes(raw)) return { scope: raw as MemoryScope };
  return { error: `--scope must be one of ${LEDGER_SCOPES.join('|')} (got "${raw}")` };
}

function parseLedgerSource(
  flags: Record<string, string | boolean>,
): { source?: MemorySource } | { error: string } {
  const raw = ledgerFlag(flags, 'source');
  if (raw === undefined) return {};
  if ((LEDGER_SOURCES as readonly string[]).includes(raw)) return { source: raw as MemorySource };
  return { error: `--source must be one of ${LEDGER_SOURCES.join('|')} (got "${raw}")` };
}

function runMemoryLedger(op: string, args: string[]): number {
  const { positionals, flags, error: argError } = parseLedgerArgs(args);
  const asJson = flags.json === true;
  const emit = (data: unknown, text: string): number => {
    if (asJson) emitJson(ok(data));
    else stdout.write(text + '\n');
    return 0;
  };
  const failWith = (message: string, usage = false): number => {
    if (asJson) emitJson(fail('INVALID_ARGUMENT', message));
    else stderr.write(message + '\n' + (usage ? HELP + '\n' : ''));
    return usage ? 2 : 1;
  };
  if (argError !== undefined) return failWith(argError, true);
  if (op === 'verify') {
    const result = verifyStoredLedger();
    return asJson
      ? (emitJson(ok(result)), result.valid ? 0 : 1)
      : (stdout.write(result.valid ? `Memory ledger valid (${result.records} records, head ${result.head})\n` : `Memory ledger INVALID: ${result.error}\n`), result.valid ? 0 : 1);
  }
  if (op === 'remember' || op === 'forget') {
    const scope = parseLedgerScope(flags);
    if ('error' in scope) return failWith(scope.error, true);
  }
  if (op === 'remember') {
    const source = parseLedgerSource(flags);
    if ('error' in source) return failWith(source.error, true);
  }
  if (op === 'recall') {
    const scope = parseLedgerScope(flags);
    if ('error' in scope) return failWith(scope.error, true);
  }
  let ledger: MemoryLedger;
  try {
    ledger = new MemoryLedger();
  } catch (error) {
    return failWith(error instanceof Error ? error.message : String(error));
  }
  try {
    if (op === 'remember') {
      const key = positionals[0];
      const text = positionals.slice(1).join(' ');
      const actor = ledgerFlag(flags, 'actor');
      if (!key || !text || !actor) {
        return failWith(
          'Usage: dirgha memory remember <key> <text...> --actor <who> [--scope user|project] [--workspace <id>] [--source cli|turn|api|import] [--json]',
          true,
        );
      }
      const scope = parseLedgerScope(flags);
      const source = parseLedgerSource(flags);
      const { entry, deduplicated } = ledger.remember(key, text, {
        actor,
        scope: 'scope' in scope ? scope.scope : undefined,
        workspace: ledgerFlag(flags, 'workspace'),
        source: 'source' in source ? source.source : undefined,
      });
      return emit(
        { entry, deduplicated },
        deduplicated
          ? `${entry.id} ${entry.key} unchanged (idempotent)`
          : `${entry.id} remembered ${entry.key} (${entry.scope}${entry.workspace ? `/${entry.workspace}` : ''})`,
      );
    }
    if (op === 'recall') {
      const limitFlag = ledgerFlag(flags, 'limit');
      const limit = limitFlag !== undefined ? Number(limitFlag) : undefined;
      if (
        limitFlag !== undefined &&
        (!/^\d+$/.test(limitFlag) || !Number.isInteger(limit) || limit! < 1)
      ) {
        return failWith('--limit must be a positive integer', true);
      }
      const scope = parseLedgerScope(flags);
      const results = ledger.recall(positionals.join(' '), {
        scope: 'scope' in scope ? scope.scope : undefined,
        workspace: ledgerFlag(flags, 'workspace'),
        actor: ledgerFlag(flags, 'actor'),
        ...(limit !== undefined ? { limit } : {}),
      });
      const text = results.length === 0
        ? 'No memories match.'
        : results.map((m) => `${m.id}  ${m.key}  [${m.scope}]  ${m.actor}  ${m.createdAt}\n  ${m.text}`).join('\n');
      return emit({ results }, text);
    }
    if (op === 'forget') {
      const key = positionals[0];
      const actor = ledgerFlag(flags, 'actor');
      const reason = ledgerFlag(flags, 'reason');
      if (!key || !actor || !reason) {
        return failWith('Usage: dirgha memory forget <key> --actor <who> --reason <why> [--scope user|project] [--workspace <id>] [--json]', true);
      }
      const scope = parseLedgerScope(flags);
      const tombstone = ledger.forget(key, {
        actor,
        reason,
        scope: 'scope' in scope ? scope.scope : undefined,
        workspace: ledgerFlag(flags, 'workspace'),
      });
      return emit({ tombstone }, `Tombstoned ${tombstone.key} (seq ${tombstone.seq})`);
    }
    return failWith(`Unknown memory command: ${op}`, true);
  } catch (error) {
    if (error instanceof MemoryLedgerError) return failWith(error.message);
    throw error;
  }
}

export const memorySubcommand: Subcommand = {
  name: 'memory',
  description: 'Inspect or edit long-term memory',
  async run(argv, ctx): Promise<number> {
    const config = await loadConfig(ctx.cwd);
    const policy = resolveMemoryPolicy({ config, env: process.env });
    const op = argv[0] ?? 'list';

    if (op === 'help' || op === '-h' || op === '--help') {
      stdout.write(HELP + '\n');
      return 0;
    }

    if (op === 'project') {
      return runProjectMemory(argv.slice(1), ctx.cwd);
    }

    if (op === 'remember' || op === 'recall' || op === 'forget' || op === 'verify') {
      return runMemoryLedger(op, argv.slice(1));
    }

    const store = createMemoryStore({ policy });

    if (op === 'list') {
      const all = await store.listTrusted();
      if (all.length === 0) {
        stdout.write(style(defaultTheme.muted, '(no memories yet — add one with `dirgha memory add <id> <desc>`)\n'));
        return 0;
      }
      const readable = filterMemoryEntriesForRead(all, 'memory list');
      if (readable.length === 0) {
        stdout.write(style(defaultTheme.muted, '(all memories withheld by content gate)\n'));
        return 0;
      }
      stdout.write(style(defaultTheme.accent, '\nDirgha memory\n\n'));
      for (const m of readable) {
        stdout.write(`  ${redactMemoryText(m.id).padEnd(36)}  ${style(defaultTheme.muted, redactMemoryText(m.type).padEnd(10))}  ${redactMemoryText(m.name)}\n`);
      }
      stdout.write('\n');
      const withheld = all.length - readable.length;
      stdout.write(style(defaultTheme.muted, `  ${readable.length} memories at ~/.dirgha/memory${withheld > 0 ? ` (${withheld} withheld)` : ''}\n`));
      return 0;
    }

    if (op === 'show') {
      const id = argv[1];
      if (!id) { stderr.write(`Missing id.\n${HELP}\n`); return 2; }
      const entry = await store.getTrusted(id);
      if (!entry) { stderr.write(`Memory "${id}" not found.\n`); return 1; }
      const gated = gateMemoryEntryForRead(entry, 'memory show');
      if (!gated) return 1;
      stdout.write(`# ${redactMemoryText(gated.name)}\n`);
      stdout.write(`id:          ${redactMemoryText(gated.id)}\n`);
      stdout.write(`type:        ${redactMemoryText(gated.type)}\n`);
      stdout.write(`description: ${redactMemoryText(gated.description)}\n`);
      stdout.write(`updatedAt:   ${redactMemoryText(gated.updatedAt)}\n\n`);
      stdout.write(redactMemoryText(gated.body).trim() || '(empty body)');
      stdout.write('\n');
      return 0;
    }

    if (op === 'search') {
      const q = argv.slice(1).join(' ');
      if (!q) { stderr.write(`Missing query.\n${HELP}\n`); return 2; }
      const hits = await store.searchTrusted(q);
      if (hits.length === 0) { stdout.write(`No memories match "${q}".\n`); return 0; }
      const readable = filterMemoryEntriesForRead(hits, 'memory search');
      if (readable.length === 0) {
        stdout.write(style(defaultTheme.muted, '(all matching memories withheld by content gate)\n'));
        return 0;
      }
      for (const m of readable) stdout.write(`  ${redactMemoryText(m.id)} — ${redactMemoryText(m.name)}\n`);
      return 0;
    }

    if (op === 'add') {
      const [, id, ...descParts] = argv;
      if (!id) { stderr.write(`Missing id.\n${HELP}\n`); return 2; }
      const now = new Date().toISOString();

      // Single-arg slugify path
      if (descParts.length === 0) {
        let slug = id.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
        if (!slug) slug = `memory-${Date.now()}`;
        const wasSlugified = slug !== id;
        try {
          await store.upsert({
            id: slug,
            type: 'user',
            name: slug,
            description: id,
            body: '',
            createdAt: now,
            updatedAt: now,
          });
        } catch (error) {
          if (error instanceof MemoryWriteBlockedError) { stderr.write(`${error.message}\n`); return 1; }
          throw error;
        }
        stdout.write(style(defaultTheme.success, `✓ added memory "${slug}"\n`));
        if (wasSlugified) {
          stdout.write(style(defaultTheme.muted, `  (slugified from "${id}")\n`));
        }
        stdout.write(style(defaultTheme.muted, `  edit ~/.dirgha/memory/${slug}.md to fill the body\n`));
        return 0;
      }

      // Two-arg form: <id> <description>
      try {
        await store.upsert({
          id,
          type: 'user',
          name: id,
          description: descParts.join(' ') || '(no description)',
          body: '',
          createdAt: now,
          updatedAt: now,
        });
      } catch (error) {
        if (error instanceof MemoryWriteBlockedError) { stderr.write(`${error.message}\n`); return 1; }
        throw error;
      }
      stdout.write(style(defaultTheme.success, `✓ added memory "${id}"\n`));
      stdout.write(style(defaultTheme.muted, `  edit ~/.dirgha/memory/${id}.md to fill the body\n`));
      return 0;
    }

    if (op === 'remove' || op === 'rm') {
      const id = argv[1];
      if (!id) { stderr.write(`Missing id.\n${HELP}\n`); return 2; }
      const existing = await store.getTrusted(id);
      if (!existing) { stderr.write(`Memory "${id}" not found.\n`); return 1; }
      try {
        await store.remove(id);
      } catch (error) {
        if (error instanceof MemoryWriteBlockedError) { stderr.write(`${error.message}\n`); return 1; }
        throw error;
      }
      stdout.write(style(defaultTheme.success, `✓ removed "${id}"\n`));
      return 0;
    }

    if (op === 'type') {
      const [, id, typeArg] = argv;
      if (!id || !typeArg) { stderr.write(`Missing args.\n${HELP}\n`); return 2; }
      if (!VALID_TYPES.includes(typeArg as MemoryType)) {
        stderr.write(`Type must be one of: ${VALID_TYPES.join(', ')}\n`);
        return 2;
      }
      const entry = await store.getTrusted(id);
      if (!entry) { stderr.write(`Memory "${id}" not found.\n`); return 1; }
      try {
        await store.upsert({ ...entry, type: typeArg as MemoryType });
      } catch (error) {
        if (error instanceof MemoryWriteBlockedError) { stderr.write(`${error.message}\n`); return 1; }
        throw error;
      }
      stdout.write(style(defaultTheme.success, `✓ "${id}" now has type ${typeArg}\n`));
      return 0;
    }

    stderr.write(`Unknown subcommand "${op}".\n${HELP}\n`);
    return 2;
  },
};
