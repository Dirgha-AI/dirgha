import { describe, expect, it } from "vitest";
import {
  createStreamUsageCollector,
  withOpenAIStreamUsageRequest,
} from "../hardening/stream-usage.js";

describe("streaming token-usage capture", () => {
  describe("OpenAI stream collector", () => {
    it("stays unknown until the provider reports usage", () => {
      const collector = createStreamUsageCollector("openai");
      collector.observe({
        id: "chatcmpl-1",
        model: "gpt-4o-2024-11-20",
        choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
      });
      collector.observe({ id: "chatcmpl-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      expect(collector.snapshot()).toEqual({
        promptTokens: "unknown",
        completionTokens: "unknown",
        model: "gpt-4o-2024-11-20",
      });
    });

    it("captures prompt/completion tokens from the final usage chunk", () => {
      const collector = createStreamUsageCollector("openai");
      collector.observe({ model: "gpt-4o", choices: [{ index: 0, delta: { content: "hi" } }] });
      collector.observe({
        id: "chatcmpl-1",
        model: "gpt-4o",
        choices: [],
        usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 },
      });
      expect(collector.snapshot()).toEqual({
        promptTokens: 12,
        completionTokens: 34,
        model: "gpt-4o",
      });
    });

    it("ignores malformed or negative usage values instead of guessing", () => {
      const collector = createStreamUsageCollector("openai");
      collector.observe({ usage: { prompt_tokens: "12", completion_tokens: -1 } });
      collector.observe({ usage: { prompt_tokens: Number.NaN, completion_tokens: Number.POSITIVE_INFINITY } });
      collector.observe(null);
      collector.observe("nope");
      expect(collector.snapshot().promptTokens).toBe("unknown");
      expect(collector.snapshot().completionTokens).toBe("unknown");
    });
  });

  describe("Anthropic stream collector", () => {
    it("captures input tokens from message_start and output tokens from message_delta", () => {
      const collector = createStreamUsageCollector("anthropic");
      collector.observe({
        type: "message_start",
        message: { model: "claude-3-5-sonnet-latest", usage: { input_tokens: 7, output_tokens: 1 } },
      });
      expect(collector.snapshot()).toMatchObject({ promptTokens: 7, completionTokens: "unknown" });
      collector.observe({ type: "message_delta", usage: { output_tokens: 19 } });
      expect(collector.snapshot()).toEqual({
        promptTokens: 7,
        completionTokens: 19,
        model: "claude-3-5-sonnet-latest",
      });
    });

    it("stays unknown when usage is never reported", () => {
      const collector = createStreamUsageCollector("anthropic");
      collector.observe({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } });
      collector.observe({ type: "message_delta" });
      expect(collector.snapshot()).toEqual({ promptTokens: "unknown", completionTokens: "unknown" });
    });
  });

  describe("withOpenAIStreamUsageRequest", () => {
    it("adds stream_options.include_usage to streaming payloads when enabled", () => {
      const payload = { model: "gpt-4o", stream: true, messages: [] };
      const updated = withOpenAIStreamUsageRequest(payload, true);
      expect(updated).not.toBe(payload);
      expect(updated.stream_options).toEqual({ include_usage: true });
      // Original payload is not mutated.
      expect(payload).not.toHaveProperty("stream_options");
    });

    it("preserves existing stream_options and include_usage", () => {
      const withOptions = { stream: true, stream_options: { include_usage: false, other: 1 } };
      expect(withOpenAIStreamUsageRequest(withOptions, true).stream_options).toEqual({
        include_usage: true,
        other: 1,
      });
      const already = { stream: true, stream_options: { include_usage: true } };
      expect(withOpenAIStreamUsageRequest(already, true)).toBe(already);
    });

    it("leaves non-streaming payloads and disabled requests unchanged", () => {
      const nonStream = { model: "gpt-4o", stream: false };
      expect(withOpenAIStreamUsageRequest(nonStream, true)).toBe(nonStream);
      const streaming = { model: "gpt-4o", stream: true };
      expect(withOpenAIStreamUsageRequest(streaming, false)).toBe(streaming);
    });
  });
});
