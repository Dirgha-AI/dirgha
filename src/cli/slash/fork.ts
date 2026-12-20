/**
 * /fork [name] and /clone [name] — branch or duplicate the current
 * session. Both leave the parent session log untouched.
 */

import type { SlashCommand } from './types.js';
import { forkSession, cloneSession, type SessionCopyMode } from '../../context/session-fork.js';

function makeCopyCommand(mode: SessionCopyMode): SlashCommand {
  const verb = mode === 'fork' ? 'Forked' : 'Cloned';
  return {
    name: mode,
    description:
      mode === 'fork'
        ? 'Fork the current session into a child (parent stays intact)'
        : 'Clone the current session into a new session',
    async execute(args, ctx) {
      const session = ctx.getSession();
      const store = ctx.getSessionStore();
      if (!session || !store) return `No active session to ${mode}.`;
      const name = args.join(' ').trim() || undefined;
      const result =
        mode === 'fork'
          ? await forkSession({ store, parentId: session.id, name })
          : await cloneSession({ store, parentId: session.id, name });
      let switched = '';
      if (ctx.switchSession) {
        try {
          switched = `\n${await ctx.switchSession(result.id)}`;
        } catch {
          switched = '';
        }
      }
      const label = result.name ? ` "${result.name}"` : '';
      return `${verb}${label} → ${result.id} (parent ${session.id} unchanged).${switched}`;
    },
  };
}

export const forkCommand: SlashCommand = makeCopyCommand('fork');
export const cloneCommand: SlashCommand = makeCopyCommand('clone');
