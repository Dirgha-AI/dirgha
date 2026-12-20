import { describe, it, expect } from "vitest";
import { renderStatusBar } from "../status-bar.js";
import type { UsageTotal } from "../../kernel/types.js";

const usage: UsageTotal = {
  inputTokens: 100,
  outputTokens: 50,
  cachedTokens: 0,
  costUsd: 0.01,
};

describe("renderStatusBar", () => {
  it("shows cumulative tokens and the active context meter", () => {
    const line = renderStatusBar({
      model: "test-model",
      sessionId: "session-1234",
      turn: 2,
      usage,
      contextTokens: 1234,
      contextWindow: 128_000,
    });
    expect(line).toContain("tokens 100/50");
    expect(line).toContain("ctx 1234/128000");
  });

  it("omits the context meter when the window is unknown", () => {
    const line = renderStatusBar({
      model: "test-model",
      sessionId: "session-1234",
      turn: 2,
      usage,
    });
    expect(line).toContain("tokens 100/50");
    expect(line).not.toContain("ctx ");
  });
});
