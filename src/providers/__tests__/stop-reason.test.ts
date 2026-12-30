import { describe, expect, it } from "vitest";
import {
  mapAnthropicStopReason,
  mapGeminiFinishReason,
  mapOpenAIFinishReason,
} from "../stop-reason.js";

describe("mapOpenAIFinishReason", () => {
  it("maps the canonical OpenAI finish reasons", () => {
    expect(mapOpenAIFinishReason("stop")).toBe("end_turn");
    expect(mapOpenAIFinishReason("length")).toBe("max_tokens");
    expect(mapOpenAIFinishReason("tool_calls")).toBe("tool_use");
    expect(mapOpenAIFinishReason("function_call")).toBe("tool_use");
    expect(mapOpenAIFinishReason("content_filter")).toBe("end_turn");
  });

  it("returns undefined for unknown, empty or missing reasons", () => {
    expect(mapOpenAIFinishReason("something_else")).toBeUndefined();
    expect(mapOpenAIFinishReason("")).toBeUndefined();
    expect(mapOpenAIFinishReason(null)).toBeUndefined();
    expect(mapOpenAIFinishReason(undefined)).toBeUndefined();
  });
});

describe("mapAnthropicStopReason", () => {
  it("maps the canonical Anthropic stop reasons", () => {
    expect(mapAnthropicStopReason("end_turn")).toBe("end_turn");
    expect(mapAnthropicStopReason("max_tokens")).toBe("max_tokens");
    expect(mapAnthropicStopReason("tool_use")).toBe("tool_use");
    expect(mapAnthropicStopReason("stop_sequence")).toBe("stop_sequence");
    expect(mapAnthropicStopReason("refusal")).toBe("end_turn");
  });

  it("returns undefined for unknown, empty or missing reasons", () => {
    expect(mapAnthropicStopReason("pause_turn")).toBeUndefined();
    expect(mapAnthropicStopReason("")).toBeUndefined();
    expect(mapAnthropicStopReason(null)).toBeUndefined();
    expect(mapAnthropicStopReason(undefined)).toBeUndefined();
  });
});

describe("mapGeminiFinishReason", () => {
  it("maps the canonical Gemini finish reasons", () => {
    expect(mapGeminiFinishReason("STOP")).toBe("end_turn");
    expect(mapGeminiFinishReason("MAX_TOKENS")).toBe("max_tokens");
  });

  it("returns undefined for reasons outside the canonical vocabulary", () => {
    expect(mapGeminiFinishReason("SAFETY")).toBeUndefined();
    expect(mapGeminiFinishReason("stop")).toBeUndefined();
    expect(mapGeminiFinishReason("")).toBeUndefined();
    expect(mapGeminiFinishReason(null)).toBeUndefined();
    expect(mapGeminiFinishReason(undefined)).toBeUndefined();
  });
});
