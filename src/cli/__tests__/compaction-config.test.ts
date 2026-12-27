/**
 * Production compaction configuration.
 *
 * The interactive, REPL and TUI paths build their compaction transform from
 * `compactionBudgetFor(modelId)`: the model's context window plus its
 * output-token capability (models.dev cache, then the price catalogue's
 * `maxOutput`, then DEFAULT_MAX_OUTPUT when unknown). These tests pin that
 * wiring so the reserve is derived from the real output budget instead of
 * zero, and that an unknown model still gets the documented fallback.
 */

import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT,
  compactionBudgetFor,
  maxOutputFor,
} from "../../intelligence/prices.js";
import {
  createCompactionTransform,
  resolveCompactionThreshold,
  summarizationMaxOutputTokens,
} from "../../context/compaction.js";
import type { Message, Provider } from "../../kernel/types.js";

const SNAPSHOT = "<state_snapshot><overall_goal>ship it</overall_goal></state_snapshot>";

function fakeProvider(): Provider & {
  calls: number;
  requests: Array<{ maxTokens?: number }>;
} {
  const provider = {
    calls: 0,
    requests: [] as Array<{ maxTokens?: number }>,
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(req: { maxTokens?: number }) {
      provider.calls++;
      provider.requests.push({ maxTokens: req.maxTokens });
      yield { type: "text_delta", delta: SNAPSHOT } as never;
    },
  };
  return provider as unknown as Provider & {
    calls: number;
    requests: Array<{ maxTokens?: number }>;
  };
}

/** History large enough to cross a given token threshold (chars / 4). */
function historyOverTokens(tokens: number): Message[] {
  const chars = tokens * 4 + 2000;
  const half = Math.ceil(chars / 2);
  const messages: Message[] = [{ role: "system", content: "you are dirgha" }];
  for (let i = 0; i < 4; i++) {
    messages.push({ role: "user", content: `question ${i} ` + "x".repeat(half) });
    messages.push({ role: "assistant", content: `answer ${i} ` + "y".repeat(half) });
  }
  return messages;
}

describe("compactionBudgetFor", () => {
  it("uses the model's context window and catalogue output budget", () => {
    // moonshotai/kimi-k2.6: 256k window, 32,768 max output in PRICES.
    expect(compactionBudgetFor("moonshotai/kimi-k2.6")).toEqual({
      contextWindow: 256_000,
      maxOutputTokens: 32_768,
    });
    expect(maxOutputFor("moonshotai/kimi-k2.6")).toBe(32_768);
  });

  it("falls back to the documented defaults for an unknown model", () => {
    expect(compactionBudgetFor("unknown/model-xyz")).toEqual({
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: DEFAULT_MAX_OUTPUT,
    });
    expect(DEFAULT_MAX_OUTPUT).toBe(8_192);
  });

  it("derives the reserve and summary cap from the production budget", () => {
    const known = compactionBudgetFor("moonshotai/kimi-k2.6");
    const knownThreshold = resolveCompactionThreshold({
      contextWindow: known.contextWindow,
      maxOutputTokens: known.maxOutputTokens,
    });
    expect(knownThreshold).toEqual({
      reserveTokens: 32_768 + 2_048,
      thresholdTokens: 256_000 - (32_768 + 2_048),
    });
    expect(
      summarizationMaxOutputTokens(knownThreshold.reserveTokens, known.maxOutputTokens),
    ).toBe(16_384);

    const unknown = compactionBudgetFor("unknown/model-xyz");
    const unknownThreshold = resolveCompactionThreshold({
      contextWindow: unknown.contextWindow,
      maxOutputTokens: unknown.maxOutputTokens,
    });
    expect(unknownThreshold).toEqual({
      reserveTokens: 8_192 + 2_048,
      thresholdTokens: DEFAULT_CONTEXT_WINDOW - (8_192 + 2_048),
    });
    expect(
      summarizationMaxOutputTokens(unknownThreshold.reserveTokens, unknown.maxOutputTokens),
    ).toBe(8_192);
  });
});

describe("production compaction transform configuration", () => {
  it("compacts a known model with its real output budget", async () => {
    const budget = compactionBudgetFor("moonshotai/kimi-k2.6");
    const { reserveTokens, thresholdTokens } = resolveCompactionThreshold({
      contextWindow: budget.contextWindow,
      maxOutputTokens: budget.maxOutputTokens,
    });
    const provider = fakeProvider();
    const ref = historyOverTokens(thresholdTokens);
    const onCompact = vi.fn();
    const transform = createCompactionTransform({
      ...budget,
      preserveLastTurns: 2,
      summarizer: provider,
      summaryModel: "moonshotai/kimi-k2.6",
      history: ref,
      onCompact,
    });

    await transform([...ref]);

    expect(onCompact).toHaveBeenCalledOnce();
    const result = onCompact.mock.calls[0][0];
    expect(result.reserveTokens).toBe(reserveTokens);
    expect(result.triggerTokens).toBe(thresholdTokens);
    expect(provider.requests[0].maxTokens).toBe(16_384);
  });

  it("compacts an unknown model with the documented fallback budget", async () => {
    const budget = compactionBudgetFor("unknown/model-xyz");
    const { reserveTokens, thresholdTokens } = resolveCompactionThreshold({
      contextWindow: budget.contextWindow,
      maxOutputTokens: budget.maxOutputTokens,
    });
    expect(reserveTokens).toBe(10_240);
    expect(thresholdTokens).toBe(53_760);
    const provider = fakeProvider();
    const ref = historyOverTokens(thresholdTokens);
    const onCompact = vi.fn();
    const transform = createCompactionTransform({
      ...budget,
      preserveLastTurns: 2,
      summarizer: provider,
      summaryModel: "unknown/model-xyz",
      history: ref,
      onCompact,
    });

    await transform([...ref]);

    expect(onCompact).toHaveBeenCalledOnce();
    const result = onCompact.mock.calls[0][0];
    expect(result.reserveTokens).toBe(10_240);
    expect(result.triggerTokens).toBe(53_760);
    expect(provider.requests[0].maxTokens).toBe(8_192);
  });
});
