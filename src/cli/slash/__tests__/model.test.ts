import { describe, expect, it, vi } from "vitest";
import { createDefaultSlashRegistry, type SlashContext } from "../../slash.js";

function fakeCtx(overrides: Partial<SlashContext> = {}): SlashContext {
  return {
    model: "test-model",
    sessionId: "test-session",
    setModel: vi.fn(),
    showHelp: () => "fallback",
    compact: async () => "",
    clear: vi.fn(),
    listSessions: async () => "",
    loadSession: async () => "",
    listSkills: async () => "",
    showCost: () => "",
    exit: vi.fn(),
    getToken: () => null,
    setToken: vi.fn(),
    apiBase: () => "https://api.dirgha.ai",
    upgradeUrl: () => "https://dirgha.ai/upgrade",
    status: vi.fn(),
    requestKey: vi.fn(),
    getMode: () => "act" as const,
    setMode: vi.fn(),
    getTheme: () => "readable" as const,
    setTheme: vi.fn(),
    getSandbox: () => "auto" as const,
    setSandbox: vi.fn(),
    getSession: () => null,
    getSessionStore: () => null,
    getProvider: () => null,
    getSummaryModel: () => "test-model",
    ...overrides,
  };
}

describe("/model slash command", () => {
  it("opens the picker with no args when pickModel is available", async () => {
    const registry = createDefaultSlashRegistry();
    const setModel = vi.fn();
    const pickModel = vi.fn(async () => "moonshotai/kimi-k2.6");
    const result = await registry.dispatch(
      "/model",
      fakeCtx({ setModel, pickModel }),
    );
    expect(pickModel).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalledWith("moonshotai/kimi-k2.6");
    expect(result.output).toBe("Model set to moonshotai/kimi-k2.6");
  });

  it("leaves the model unchanged when the picker is cancelled", async () => {
    const registry = createDefaultSlashRegistry();
    const setModel = vi.fn();
    const pickModel = vi.fn(async () => null);
    const result = await registry.dispatch(
      "/model",
      fakeCtx({ setModel, pickModel }),
    );
    expect(setModel).not.toHaveBeenCalled();
    expect(result.output).toBeUndefined();
  });

  it("keeps the text output when no picker is available (plain mode)", async () => {
    const registry = createDefaultSlashRegistry();
    const result = await registry.dispatch("/model", fakeCtx());
    expect(result.output).toContain("Current model: test-model");
  });

  it("resolves a unique partial id", async () => {
    const registry = createDefaultSlashRegistry();
    const setModel = vi.fn();
    const result = await registry.dispatch(
      "/model sonnet-4",
      fakeCtx({ setModel }),
    );
    expect(setModel).toHaveBeenCalledWith("claude-sonnet-4-6");
    expect(result.output).toBe("Model set to claude-sonnet-4-6");
  });

  it("lists candidates when the query is ambiguous", async () => {
    const registry = createDefaultSlashRegistry();
    const setModel = vi.fn();
    const result = await registry.dispatch(
      "/model claude",
      fakeCtx({ setModel }),
    );
    expect(setModel).not.toHaveBeenCalled();
    expect(result.output).toContain('Ambiguous model "claude"');
    expect(result.output).toContain("claude-sonnet-4-6");
  });

  it("accepts a provider-qualified unknown id and rejects bare unknown names", async () => {
    const registry = createDefaultSlashRegistry();
    const setModel = vi.fn();
    const ok = await registry.dispatch(
      "/model custom-provider/custom-model",
      fakeCtx({ setModel }),
    );
    expect(setModel).toHaveBeenCalledWith("custom-provider/custom-model");
    expect(ok.output).toContain("not in the price catalogue");

    const bad = await registry.dispatch(
      "/model totally-unknown-xyz",
      fakeCtx({ setModel }),
    );
    expect(bad.output).toContain("Invalid model");
  });
});
