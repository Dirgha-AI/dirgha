/**
 * `dirgha state` — query the unified session state index.
 *
 * Lists recent sessions with their cross-referenced checkpoints and
 * cron jobs. Use `--session <id>` to dump full details for one entry.
 */

import { listSessionTree, querySession } from '../../state/index.js';
import { renderSessionTree } from '../../state/session-tree.js';
import type { Subcommand } from './index.js';

export const stateSubcommand: Subcommand = {
  name: 'state',
  description: 'Query unified session state (sessions, checkpoints, cron jobs)',
  aliases: [],
  async run(args: string[]): Promise<number> {
    if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
      process.stdout.write('usage: dirgha state [--session <id>]\n  Query unified session state (sessions, checkpoints, cron jobs)\n');
      return 0;
    }
    const sessionArg =
      args.find(a => a.startsWith('--session='))?.split('=')[1] ??
      (args[0] === '--session' ? args[1] : undefined);

    if (sessionArg) {
      const entry = await querySession(sessionArg);
      if (!entry) {
        process.stdout.write(`No session found: ${sessionArg}\n`);
        return 1;
      }
      process.stdout.write(JSON.stringify(entry, null, 2) + '\n');
      return 0;
    }

    // List recent sessions as a tree (children under their parent).
    const tree = await listSessionTree(20);
    if (tree.length === 0) {
      process.stdout.write('No sessions recorded yet.\n');
      return 0;
    }

    process.stdout.write('Recent sessions (tree):\n\n');
    for (const line of renderSessionTree(tree, { detail: true })) {
      process.stdout.write(`  ${line}\n`);
    }
    process.stdout.write('\nUse: dirgha state --session <id> for full details\n');
    return 0;
  },
};
