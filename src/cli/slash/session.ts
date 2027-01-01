/**
 * /session — list sessions, load, rename, branch, or browse the lineage
 * tree. Branching is wired through `context/branch.ts`; the tree comes
 * from `context/session-tree.ts` (lineage persisted in each JSONL log).
 */

import { unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { SlashCommand } from './types.js';
import { branchSession } from '../../context/branch.js';
import {
  loadSessionForest,
  renderSessionTree,
  resolveSessionRef,
} from '../../context/session-tree.js';
import { renameSession, unregisterSession } from '../../state/index.js';
import { renameSessionTitle } from '../../context/session-fork.js';

function usage(): string {
  return [
    'Usage:',
    '  /session list                        List saved sessions (20 most recent)',
    '  /session tree                        Show the session lineage tree',
    '  /session jump <#n|id>                Load a session from the tree',
    '  /session load <id>                   Resume a session',
    '  /session rename <id> <title>         Give a session a human-readable name',
    '  /session delete <id>                 Delete a saved session',
    '  /session branch <name>               Branch the current session with a summary',
  ].join('\n');
}

export const sessionCommand: SlashCommand = {
  name: 'session',
  description: 'Session management: list / load / rename / branch',
  async execute(args, ctx) {
    const op = args[0];
    if (!op || op === 'list') return ctx.listSessions();
    if (op === 'load' && args[1]) return ctx.loadSession(args[1]);

    if (op === 'tree') {
      const store = ctx.getSessionStore();
      if (!store) return 'No session store available in this context.';
      const forest = await loadSessionForest(store);
      return renderSessionTree(forest, { currentId: ctx.getSession()?.id });
    }

    if (op === 'jump') {
      const ref = args[1];
      if (!ref) return `Missing session reference.\n${usage()}`;
      const store = ctx.getSessionStore();
      if (!store) return 'No session store available in this context.';
      const forest = await loadSessionForest(store);
      const resolved = resolveSessionRef(forest, ref);
      if (!resolved.ok) {
        return resolved.reason === 'ambiguous'
          ? `Ambiguous session ref "${ref}": ${resolved.matches.join(', ')}`
          : `No session matches "${ref}".`;
      }
      return ctx.loadSession(resolved.node.id);
    }

    if (op === 'rename') {
      const id = args[1];
      const title = args.slice(2).join(" ");
      if (!id || !title) return `Missing argument.\n${usage()}`;
      const store = ctx.getSessionStore();
      const target = id === ctx.sessionId ? ctx.getSession() : await store?.open(id);
      if (target) {
        await renameSessionTitle(target, title);
      } else {
        const ok = await renameSession(id, title);
        if (!ok) return `Session "${id}" not found.`;
      }
      return `Session "${id.slice(0, 12)}…" renamed to "${title}".`;
    }

    if (op === 'delete') {
      const id = args[1];
      if (!id) return `Missing session id.\n${usage()}`;
      if (id === ctx.sessionId) return 'Cannot delete the active session; switch sessions first.';
      const store = ctx.getSessionStore();
      if (!store) return 'No session store available in this context.';
      if (basename(id) !== id || id.includes('\0') || id.includes('/') || id.includes('\\')) {
        return `Invalid session id: "${id}".`;
      }
      let fileExisted = true;
      try {
        await unlink(join(store.directory, `${id}.jsonl`));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') fileExisted = false;
        else throw err;
      }
      const indexExisted = await unregisterSession(id);
      if (!fileExisted && !indexExisted) return `Session "${id}" not found.`;
      return `Deleted session "${id}".`;
    }

    if (op === 'branch') {
      const name = args.slice(1).join('-');
      if (!name) return `Missing branch name.\n${usage()}`;
      const parent = ctx.getSession();
      const store = ctx.getSessionStore();
      const provider = ctx.getProvider();
      const summaryModel = ctx.getSummaryModel();
      if (!parent || !store) return 'No active session to branch from.';
      if (!provider) return 'No provider configured — cannot summarise parent context.';
      const { child, summary } = await branchSession(parent, store, {
        name,
        summarizer: provider,
        summaryModel,
      });
      return [
        `Branched → ${child.id}`,
        '',
        'Summary carried into child:',
        summary.split('\n').map(l => `  ${l}`).join('\n'),
      ].join('\n');
    }

    return `Unknown subcommand "${op}".\n${usage()}`;
  },
};
