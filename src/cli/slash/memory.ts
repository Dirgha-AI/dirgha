/**
 * /memory — operate on the long-term memory store at ~/.dirgha/memory.
 * Subcommands: list, show <id>, add <id> <description>, remove <id>,
 * search <query>. Bodies for `add` come from the args after the
 * description and are stored as markdown.
 */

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
  appendProjectMemory,
  locateProjectMemoryFile,
  readProjectMemory,
} from '../../context/project-memory.js';
import type { SlashCommand } from './types.js';

const VALID_TYPES: MemoryType[] = ['user', 'feedback', 'project', 'reference'];

function usage(): string {
  return [
    'Usage:',
    '  /memory                                 List memories',
    '  /memory list                            Same as above',
    '  /memory show <id>                       Dump a single memory',
    '  /memory search <query>                  Full-text search',
    '  /memory add <id> <description>          Add a note (body = stdin later; for now, empty)',
    '  /memory remove <id>                     Delete a memory',
    '  /memory type <id> <type>                Set type (user|feedback|project|reference)',
    '  /memory project [show|path|append <text>]  Read/append AGENTS.md/CLAUDE.md project memory',
  ].join('\n');
}

export const memoryCommand: SlashCommand = {
  name: 'memory',
  description: 'Inspect or edit long-term memory in ~/.dirgha/memory',
  async execute(args) {
    const config = await loadConfig(process.cwd());
    const policy = resolveMemoryPolicy({ config, env: process.env });
    const op = args[0] ?? 'list';

    if (op === 'project') {
      const sub = args[1] ?? 'show';
      if (sub === 'path') {
        const loc = locateProjectMemoryFile(process.cwd());
        return loc ? loc.path : 'No project memory file found (DIRGHA.md, CLAUDE.md or AGENTS.md).';
      }
      if (sub === 'show') {
        const found = await readProjectMemory(process.cwd());
        if (!found) return 'No project memory file found (DIRGHA.md, CLAUDE.md or AGENTS.md).';
        return `# ${found.path}\n\n${found.content.trimEnd()}`;
      }
      if (sub === 'append') {
        const text = args.slice(2).join(' ').trim();
        if (!text) return `Missing text to append.\n${usage()}`;
        const result = await appendProjectMemory(process.cwd(), text, { createFile: 'AGENTS.md' });
        return `${result.created ? 'Created' : 'Appended to'} ${result.path}.`;
      }
      return `Unknown project subcommand "${sub}".\n${usage()}`;
    }

    const store = createMemoryStore({ policy });

    if (op === 'list') {
      const all = await store.listTrusted();
      if (all.length === 0) return '(no memories yet — add one with `/memory add <id> <desc>`)';
      const readable = filterMemoryEntriesForRead(all, 'memory list');
      if (readable.length === 0) return '(all memories withheld by content gate)';
      const withheld = all.length - readable.length;
      const lines = readable.map(
        (m) => `  ${redactMemoryText(m.id).padEnd(30)}  ${redactMemoryText(m.type).padEnd(10)}  ${redactMemoryText(m.name)}`,
      );
      if (withheld > 0) lines.push(`  (${withheld} withheld by content gate)`);
      return lines.join('\n');
    }

    if (op === 'show') {
      const id = args[1];
      if (!id) return `Missing id.\n${usage()}`;
      const entry = await store.getTrusted(id);
      if (!entry) return `Memory "${id}" not found.`;
      const gated = gateMemoryEntryForRead(entry, 'memory show');
      if (!gated) return `Memory "${id}" withheld by content gate (rule ids reported on stderr).`;
      return [
        `# ${redactMemoryText(gated.name)}`,
        `id:          ${redactMemoryText(gated.id)}`,
        `type:        ${redactMemoryText(gated.type)}`,
        `description: ${redactMemoryText(gated.description)}`,
        `updatedAt:   ${redactMemoryText(gated.updatedAt)}`,
        '',
        redactMemoryText(gated.body).trim() || '(empty body)',
      ].join('\n');
    }

    if (op === 'search') {
      const q = args.slice(1).join(' ');
      if (!q) return `Missing query.\n${usage()}`;
      const hits = await store.searchTrusted(q);
      if (hits.length === 0) return `No memories match "${q}".`;
      const readable = filterMemoryEntriesForRead(hits, 'memory search');
      if (readable.length === 0) return '(all matching memories withheld by content gate)';
      return readable
        .map((m) => `  ${redactMemoryText(m.id)} — ${redactMemoryText(m.name)}`)
        .join('\n');
    }

    if (op === 'add') {
      const [, id, ...descParts] = args;
      if (!id) return `Missing id.\n${usage()}`;
      const now = new Date().toISOString();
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
        if (error instanceof MemoryWriteBlockedError) return error.message;
        throw error;
      }
      return `Added memory "${id}". Edit ~/.dirgha/memory/${id}.md to fill the body.`;
    }

    if (op === 'remove' || op === 'rm') {
      const id = args[1];
      if (!id) return `Missing id.\n${usage()}`;
      const existing = await store.getTrusted(id);
      if (!existing) return `Memory "${id}" not found.`;
      try {
        await store.remove(id);
      } catch (error) {
        if (error instanceof MemoryWriteBlockedError) return error.message;
        throw error;
      }
      return `Removed "${id}".`;
    }

    if (op === 'type') {
      const [, id, typeArg] = args;
      if (!id || !typeArg) return `Missing args.\n${usage()}`;
      if (!VALID_TYPES.includes(typeArg as MemoryType)) {
        return `Type must be one of: ${VALID_TYPES.join(', ')}`;
      }
      const entry = await store.getTrusted(id);
      if (!entry) return `Memory "${id}" not found.`;
      try {
        await store.upsert({ ...entry, type: typeArg as MemoryType });
      } catch (error) {
        if (error instanceof MemoryWriteBlockedError) return error.message;
        throw error;
      }
      return `Memory "${id}" now has type ${typeArg}.`;
    }

    return `Unknown subcommand "${op}".\n${usage()}`;
  },
};
