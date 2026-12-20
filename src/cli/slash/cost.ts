/**
 * /cost — per-turn and cumulative token usage with estimated cost for
 * the current session. Usage entries are read back from the session
 * JSONL log and priced through the injectable price table.
 */

import {
  collectUsageFromSession,
  renderCostReport,
  summarizeUsage,
} from '../../observability/usage.js';
import type { SlashCommand } from './types.js';

export const costCommand: SlashCommand = {
  name: 'cost',
  description: 'Show per-turn token usage and estimated cost',
  async execute(_args, ctx) {
    const session = ctx.getSession();
    if (!session) return ctx.showCost();
    const records = await collectUsageFromSession(session, ctx.model);
    if (records.length === 0) return ctx.showCost();
    return renderCostReport(summarizeUsage(records), session.id);
  },
};
