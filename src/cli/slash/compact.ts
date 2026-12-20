/**
 * /compact [instructions] — preview or apply a manual compaction of the
 * running transcript.
 *
 *   /compact                 preview kept/dropped messages + token estimate
 *   /compact run [text]      apply, folding `text` into the summary prompt
 *
 * The REPL's SlashContext.compact() owns the live history and provider, so
 * this command only parses nothing and delegates.
 */

import type { SlashCommand } from './types.js';

export const compactCommand: SlashCommand = {
  name: 'compact',
  description: 'Preview or run context compaction (/compact run [instructions])',
  async execute(args, ctx) {
    return ctx.compact(args);
  },
};
