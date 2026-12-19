/**
 * /rewind — list turn checkpoints or restore the workspace + transcript
 * to the checkpoint taken before a given turn.
 */

import type { SlashCommand } from './types.js';
import { listTurnCheckpoints, rewindToCheckpoint } from '../../context/workspace-checkpoints.js';

export const rewindCommand: SlashCommand = {
  name: 'rewind',
  description: 'Restore workspace + transcript to a turn checkpoint (or list them)',
  aliases: ['checkpoints'],
  async execute(args, ctx) {
    const session = ctx.getSession();
    if (!session) return 'No active session to rewind.';
    const checkpoints = await listTurnCheckpoints(session);
    if (checkpoints.length === 0) {
      return 'No turn checkpoints yet — one is snapshotted before each turn.';
    }
    const op = args[0];
    if (!op || op === 'list' || op === '--list') {
      const lines = checkpoints.map((c) => {
        const when = c.ts.slice(0, 19).replace('T', ' ');
        const label = c.label ? `  "${c.label.slice(0, 60)}"` : '';
        return `  turn ${c.turn}  ${when}  ${c.checkpointId}${label}`;
      });
      return ['Turn checkpoints (use /rewind <turn|id>):', ...lines].join('\n');
    }
    const result = await rewindToCheckpoint(session, op, {
      ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
    });
    ctx.reloadHistory?.(result.messages);
    return `Rewound to turn ${result.turnCheckpoint.turn} — restored workspace at ${result.checkpoint.cwd} (${result.messages.length} messages kept).`;
  },
};
