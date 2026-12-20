/** /rename <title> — give the active session a human-readable name. */

import type { SlashCommand } from './types.js';
import { renameSessionTitle } from '../../context/session-fork.js';

export const renameCommand: SlashCommand = {
  name: 'rename',
  description: 'Name the current session (shown in /resume picker)',
  async execute(args, ctx) {
    const title = args.join(' ').trim();
    if (!title) return 'Usage: /rename <session name>';
    const session = ctx.getSession();
    if (!session) return 'No active session to rename.';
    await renameSessionTitle(session, title);
    return `Session ${session.id.slice(0, 8)}… renamed to "${title}".`;
  },
};
