/**
 * /status — runtime snapshot for the current REPL session: model,
 * provider, context-window fill, session id and uptime. Context usage and
 * start time come from the session JSONL log when one is attached;
 * otherwise the process start time is used.
 */

import { contextWindowFor } from '../../intelligence/prices.js';
import { renderRuntimeStatus } from '../../observability/status.js';
import { enrichProviderKeyError } from '../provider-defaults.js';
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

    // A missing provider key is a normal first-run state, not a crash: show
    // the status block with the provider marked unavailable and one
    // actionable line instead of letting ProviderError escape as a stack.
    let provider: string | undefined;
    let providerError: string | undefined;
    try {
      provider = ctx.getProvider()?.id;
    } catch (err) {
      providerError = err instanceof Error ? err.message : String(err);
    }

    const output = renderRuntimeStatus({
      model,
      provider: provider ?? (providerError ? 'unavailable' : undefined),
      sessionId: ctx.sessionId,
      startedAtMs,
      contextTokens,
      contextWindow: contextWindowFor(model),
    });
    if (!providerError) return output;
    return `${output}\n  note           : ${enrichProviderKeyError(providerError)}`;
  },
};
