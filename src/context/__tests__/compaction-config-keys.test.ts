/**
 * `compaction { auto, keep.tokens, buffer }` config keys (S-10 / C-14).
 *
 * - `buffer` holds back headroom tokens below the model window so the
 *   threshold fires earlier.
 * - `keep.tokens` keeps at least that many recent tokens (whole turns)
 *   verbatim across a compaction.
 * - `auto: false` stops threshold compaction; `/compact` and post-400
 *   overflow recovery (forced) still compact.
 */

import { describe, expect, it, vi } from "vitest";
import {
  compactionConfigFields,
  createCompactionTransform,
  maybeCompact,
  resolveCompactionThreshold,
} from "../compaction.js";
import { DEFAULT_CONFIG } from "../../cli/config.js";
import type { Message, Provider } from "../../kernel/types.js";

const SNAPSHOT = "<state_snapshot><overall_goal>ship it</overall_goal></state_snapshot>";

function fakeProvider(): Provider & { calls: number } {
  const provider = {
    calls: 0,
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream() {
      provider.calls++;
      yield { type: "text_delta", delta: SNAPSHOT } as never;
    },
  };
  return provider as unknown as Provider & { calls: number };
}

function markedHistory(turns: number): Message[] {
  const messages: Message[] = [{ role: "system", content: "you are dirgha" }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: `q${i} ` + "x".repeat(200) });
    messages.push({ role: "assistant", content: `a${i} ` + "y".repeat(200) });
  }
  return messages;
}

function keptQuestions(messages: Message[]): string[] {
  return messages
    .filter((m) => m.role === "user")
    .map((m) => /^q(\d+)/.exec(typeof m.content === "string" ? m.content : "")?.[0] ?? "")
    .filter((marker) => marker !== "");
}

describe("compaction.buffer", () => {
  it("subtracts headroom from the derived threshold", () => {
    const base = resolveCompactionThreshold({ contextWindow: 100_000, maxOutputTokens: 1_000 });
    const buffered = resolveCompactionThreshold({
      contextWindow: 100_000,
      maxOutputTokens: 1_000,
      bufferTokens: 5_000,
    });
    expect(buffered.reserveTokens).toBe(base.reserveTokens);
    expect(buffered.thresholdTokens).toBe(base.thresholdTokens - 5_000);
  });

  it("never drives the threshold below one token", () => {
    expect(
      resolveCompactionThreshold({
        contextWindow: 1_000,
        maxOutputTokens: 10,
        reserveTokens: 100,
        bufferTokens: 100_000,
      }).thresholdTokens,
    ).toBe(1);
  });

  it("fires earlier when an explicit trigger is buffered", async () => {
    const messages = markedHistory(6);
    const probe = fakeProvider();
    const { tokensBefore } = await maybeCompact(messages, {
      triggerTokens: 1_000_000,
      preserveLastTurns: 2,
      summarizer: probe,
      summaryModel: "m",
    });

    const noBuffer = await maybeCompact(messages, {
      triggerTokens: tokensBefore + 50,
      preserveLastTurns: 2,
      summarizer: fakeProvider(),
      summaryModel: "m",
    });
    expect(noBuffer.compacted).toBe(false);

    const withBuffer = await maybeCompact(messages, {
      triggerTokens: tokensBefore + 50,
      bufferTokens: 100,
      preserveLastTurns: 2,
      summarizer: fakeProvider(),
      summaryModel: "m",
    });
    expect(withBuffer.compacted).toBe(true);
    expect(withBuffer.triggerTokens).toBe(tokensBefore + 50 - 100);
  });
});

describe("compaction.keep.tokens", () => {
  it("keeps more of the recent conversation than the turn floor alone", async () => {
    const messages = markedHistory(6);
    const turnsOnly = await maybeCompact(messages, {
      triggerTokens: 10,
      preserveLastTurns: 1,
      summarizer: fakeProvider(),
      summaryModel: "m",
    });
    const withKeep = await maybeCompact(messages, {
      triggerTokens: 10,
      preserveLastTurns: 1,
      keepTokens: 400,
      summarizer: fakeProvider(),
      summaryModel: "m",
    });

    expect(turnsOnly.compacted).toBe(true);
    expect(withKeep.compacted).toBe(true);
    const keptTurns = keptQuestions(turnsOnly.messages);
    const keptWithKeep = keptQuestions(withKeep.messages);
    expect(keptTurns).toEqual(["q5"]);
    expect(keptWithKeep.length).toBeGreaterThan(keptTurns.length);
    expect(keptWithKeep[keptWithKeep.length - 1]).toBe("q5");
  });
});

describe("compaction.auto", () => {
  it("skips threshold compaction when auto is false", async () => {
    const provider = fakeProvider();
    const result = await maybeCompact(markedHistory(6), {
      triggerTokens: 10,
      preserveLastTurns: 2,
      auto: false,
      summarizer: provider,
      summaryModel: "m",
    });
    expect(result.compacted).toBe(false);
    expect(provider.calls).toBe(0);
  });

  it("still compacts on a forced overflow recovery", async () => {
    const provider = fakeProvider();
    const result = await maybeCompact(markedHistory(6), {
      triggerTokens: 10,
      preserveLastTurns: 2,
      auto: false,
      force: true,
      mode: "overflow",
      summarizer: provider,
      summaryModel: "m",
    });
    expect(result.compacted).toBe(true);
    expect(result.trigger).toBe("overflow");
    expect(provider.calls).toBeGreaterThan(0);
  });

  it("is honoured by the production compaction transform", async () => {
    const ref = markedHistory(6);
    const onCompact = vi.fn();
    const transform = createCompactionTransform({
      contextWindow: 1_000,
      maxOutputTokens: 100,
      preserveLastTurns: 2,
      auto: false,
      summarizer: fakeProvider(),
      summaryModel: "m",
      history: ref,
      onCompact,
    });
    await transform([...ref]);
    expect(onCompact).not.toHaveBeenCalled();
  });
});

describe("compactionConfigFields", () => {
  it("maps the config block to module option fields", () => {
    expect(
      compactionConfigFields({ auto: false, buffer: 2_000, keep: { tokens: 8_000 } }),
    ).toEqual({ auto: false, bufferTokens: 2_000, keepTokens: 8_000 });
    expect(compactionConfigFields(undefined)).toEqual({});
    expect(compactionConfigFields({ auto: true, keep: {} })).toEqual({ auto: true });
  });

  it("ships documented defaults in the config", () => {
    expect(DEFAULT_CONFIG.compaction).toMatchObject({
      triggerTokens: 120_000,
      preserveLastTurns: 6,
      auto: true,
      buffer: 0,
    });
  });
});
