/**
 * /status — runtime snapshot for the current REPL session: model,
 * provider, context-window fill, session id and uptime. Context usage and
 * start time come from the session JSONL log when one is attached;
 * otherwise the process start time is used.
 */

import { contextWindowFor } from '../../intelligence/prices.js';
import { renderRuntimeStatus } from '../../observability/status.js';
import type { SlashCommand } from './types.js';

export const statusCommand: SlashCommand = {
  name: 'status',
  description: 'Runtime status: model, provider, context %, session, uptime',
  async execute(_args, ctx) {
    const session = ctx.getSession();
    let startedAtMs = Date.now() - process.uptime() * 1000;
    let contextTokens: number | undefined;
    let model = ctx.model;

    if (session) {
      // Metadata-only read (timestamps, model name, usage totals): raw so a
      // poisoned message cannot print a drop report from /status. Fall back to
      // the gated stream for older/structural session objects.
      const stream = session.replayTrusted
        ? session.replayTrusted()
        : session.replay();
      for await (const entry of stream) {
        const ts = Date.parse(entry.ts);
        if (Number.isFinite(ts) && ts < startedAtMs) startedAtMs = ts;
        if (entry.type === 'model_change') model = entry.to;
        if (entry.type === 'usage') {
          contextTokens = entry.usage.inputTokens + entry.usage.outputTokens;
        }
      }
    }

    return renderRuntimeStatus({
      model,
      provider: ctx.getProvider()?.id,
      sessionId: ctx.sessionId,
      startedAtMs,
      contextTokens,
      contextWindow: contextWindowFor(model),
    });
  },
};
