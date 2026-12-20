/**
 * Production background runner: bridges the background agent manager to a
 * SubagentDelegator so each run gets its own session, scoped tool registry
 * and abort handle.
 */

import type { SubagentDelegator } from "../subagents/delegator.js";
import type {
  BackgroundRunHooks,
  BackgroundRunRequest,
  BackgroundRunResult,
  BackgroundRunner,
} from "./background.js";

export interface SubagentBackgroundRunnerOptions {
  delegator: SubagentDelegator;
  maxTurns?: number;
}

export class SubagentBackgroundRunner implements BackgroundRunner {
  constructor(private readonly opts: SubagentBackgroundRunnerOptions) {}

  async run(
    request: BackgroundRunRequest,
    hooks: BackgroundRunHooks,
  ): Promise<BackgroundRunResult> {
    const result = await this.opts.delegator.delegate({
      prompt: request.prompt,
      toolAllowlist: request.toolAllowlist,
      maxTurns: this.opts.maxTurns ?? 12,
      ...(request.model !== undefined ? { model: request.model } : {}),
      signal: hooks.signal,
    });
    return {
      output: result.output,
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      },
      sessionId: result.sessionId,
    };
  }
}
