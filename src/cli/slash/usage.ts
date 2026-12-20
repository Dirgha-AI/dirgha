/**
 * /usage — aggregate token usage and cost across saved sessions.
 *
 * Each session's JSONL log is the source of truth: `usage` entries are
 * replayed, attributed to the model active at the time, priced, and
 * folded into one report. An optional argument caps how many of the most
 * recently named session files are scanned.
 */

import {
  collectUsageFromSession,
  renderUsageReport,
  summarizeUsage,
} from '../../observability/usage.js';
import type { SlashCommand } from './types.js';

export const usageCommand: SlashCommand = {
  name: 'usage',
  description: 'Aggregate token usage and cost across saved sessions',
  async execute(args, ctx) {
    const store = ctx.getSessionStore();
    if (!store) return 'No session store available in this context.';

    const requested = args[0] ? Number.parseInt(args[0], 10) : NaN;
    const limit = Number.isFinite(requested) && requested > 0 ? requested : 50;

    const ids = (await store.list()).slice(-limit);
    if (ids.length === 0) return 'No saved sessions.';

    const sessions: Array<{
      sessionId: string;
      summary: ReturnType<typeof summarizeUsage>;
    }> = [];
    for (const id of ids) {
      const session = await store.open(id);
      if (!session) continue;
      const records = await collectUsageFromSession(session, ctx.model);
      if (records.length === 0) continue;
      sessions.push({ sessionId: id, summary: summarizeUsage(records) });
    }
    return renderUsageReport(sessions);
  },
};
