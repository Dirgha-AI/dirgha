import { describe, expect, it, vi } from "vitest";
import type * as Monaco from "monaco-editor/esm/vs/editor/editor.api.js";

import type { SettingsSnapshot } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import {
  createGhostTextProvider,
  createRuntimeCompletionEndpoint,
  inlineCompletionAvailability,
  installGhostTextProvider,
  readInlineCompletionSettings,
  type CompletionEndpoint,
  type CompletionRequest,
  type GhostTextConfig,
  type InlineCompletionsRegistry,
} from "./ghostText";

function baseSettings(
  overrides: Partial<SettingsSnapshot> = {},
): SettingsSnapshot {
  return {
    configPath: "/tmp/deepcode_config.json",
    configRevision: "rev-1",
    agents: { defaults: { model: "test-model" } },
    security: {},
    permissionModeExplicit: false,
    userAccessPreset: null,
    projectAccessPreset: null,
    resolvedDefaultSecurityProfile: {
      accessPreset: "ask",
      permissionMode: "default",
      commandSandbox: true,
      filesystemScope: "workspace",
      approvalPolicy: "on_request",
      permissionRules: [],
    },
    resolvedDefaultSecuritySource: "built_in",
    ignoredProjectSecurity: [],
    providers: [
      {
        id: "local",
        name: "ollama",
        label: "Local",
        configured: true,
        credentialSource: "not_required",
        apiBase: "http://127.0.0.1:11434/v1",
        local: true,
      },
    ],
    models: [],
    ...overrides,
  };
}

function offsetAt(text: string, lineNumber: number, column: number): number {
  const lines = text.split("\n");
  let offset = 0;
  for (let line = 0; line < lineNumber - 1; line += 1) {
    offset += (lines[line]?.length ?? 0) + 1;
  }
  return offset + column - 1;
}

function fakeModel(text: string, path = "/workspace/src/app.ts", language = "typescript") {
  return {
    getValue: () => text,
    getOffsetAt: (position: { lineNumber: number; column: number }) =>
      offsetAt(text, position.lineNumber, position.column),
    getLanguageId: () => language,
    uri: { path },
  } as unknown as Monaco.editor.ITextModel;
}

function positionAtEnd(text: string): Monaco.Position {
  const lines = text.split("\n");
  return {
    lineNumber: lines.length,
    column: (lines.at(-1)?.length ?? 0) + 1,
  } as Monaco.Position;
}

function fakeToken() {
  let cancelled = false;
  const listeners = new Set<(event: unknown) => unknown>();
  return {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested(listener: (event: unknown) => unknown) {
      listeners.add(listener);
      return {
        dispose() {
          listeners.delete(listener);
        },
      };
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      for (const listener of [...listeners]) listener({});
    },
  } as unknown as Monaco.CancellationToken & { cancel(): void };
}

const context = {
  triggerKind: 0,
  selectedSuggestionInfo: undefined,
  includeInlineEdits: false,
  includeInlineCompletions: true,
  requestIssuedDateTime: 0,
  earliestShownDateTime: 0,
} as unknown as Monaco.languages.InlineCompletionContext;

function applyCompletion(
  text: string,
  position: { lineNumber: number; column: number },
  item: { insertText: string | { snippet: string }; range?: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } },
): string {
  const range = item.range;
  if (!range) {
    const offset = offsetAt(text, position.lineNumber, position.column);
    const insert = typeof item.insertText === "string" ? item.insertText : item.insertText.snippet;
    return text.slice(0, offset) + insert + text.slice(offset);
  }
  const start = offsetAt(text, range.startLineNumber, range.startColumn);
  const end = offsetAt(text, range.endLineNumber, range.endColumn);
  const insert = typeof item.insertText === "string" ? item.insertText : item.insertText.snippet;
  return text.slice(0, start) + insert + text.slice(end);
}

describe("inline completion settings", () => {
  it("defaults to off and clamps stored values", () => {
    expect(readInlineCompletionSettings(null)).toEqual({
      enabled: false,
      debounceMs: 120,
      latencyBudgetMs: 800,
      maxTokens: 64,
    });
    const settings = baseSettings({
      editor: {
        inlineCompletions: {
          enabled: true,
          debounceMs: 99999,
          latencyBudgetMs: 1,
          maxTokens: 9999,
        },
      },
    });
    expect(readInlineCompletionSettings(settings)).toEqual({
      enabled: true,
      debounceMs: 2000,
      latencyBudgetMs: 100,
      maxTokens: 512,
    });
  });

  it("reports honest disabled reasons", () => {
    expect(inlineCompletionAvailability(baseSettings())).toEqual({
      available: false,
      reason: "disabled",
    });
    const enabled = {
      editor: {
        inlineCompletions: {
          enabled: true,
          debounceMs: 120,
          latencyBudgetMs: 800,
          maxTokens: 64,
        },
      },
    };
    expect(
      inlineCompletionAvailability(
        baseSettings({ ...enabled, agents: { defaults: { model: "" } } }),
      ),
    ).toEqual({ available: false, reason: "no_model" });
    expect(
      inlineCompletionAvailability(
        baseSettings({ ...enabled, providers: [] }),
      ),
    ).toEqual({ available: false, reason: "no_provider" });
    expect(inlineCompletionAvailability(baseSettings(enabled))).toEqual({
      available: true,
      reason: null,
    });
  });
});

describe("runtime completion endpoint", () => {
  it("calls editor/complete with the bounded request", async () => {
    const request = vi.fn(async () => ({ text: " = 42", model: "test-model" }));
    const endpoint = createRuntimeCompletionEndpoint({
      request,
    } as unknown as Pick<ClientRuntime, "request">);
    const result = await endpoint.complete({
      path: "/workspace/a.ts",
      language: "typescript",
      prefix: "const answer",
      suffix: "",
      workspacePath: "/workspace",
      maxTokens: 64,
      timeoutMs: 600,
    });
    expect(result).toEqual({ text: " = 42", model: "test-model" });
    expect(request).toHaveBeenCalledWith("editor/complete", {
      path: "/workspace/a.ts",
      language: "typescript",
      prefix: "const answer",
      suffix: "",
      workspacePath: "/workspace",
      maxTokens: 64,
      timeoutMs: 600,
    });
  });
});

describe("ghost text provider", () => {
  it("shows ghost text within 800 ms on a mock endpoint", async () => {
    const complete = vi.fn(async (_request: CompletionRequest) => ({
      text: " = 42",
    }));
    const { provider, dispose } = createGhostTextProvider({
      endpoint: { complete },
      debounceMs: 20,
      latencyBudgetMs: 800,
      maxTokens: 64,
    });
    const model = fakeModel("const answer");
    const position = positionAtEnd("const answer");
    const started = Date.now();
    const result = await provider.provideInlineCompletions(
      model,
      position,
      context,
      fakeToken(),
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(800);
    expect(result?.items[0]?.insertText).toBe(" = 42");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      path: "/workspace/src/app.ts",
      language: "typescript",
      prefix: "const answer",
      suffix: "",
      maxTokens: 64,
    });
    dispose();
  });

  it("Tab accepts the suggested insertion at the cursor", async () => {
    const complete = vi.fn(async () => ({ text: " = 42" }));
    const registry: InlineCompletionsRegistry = {
      registerInlineCompletionsProvider: vi.fn(() => ({ dispose: vi.fn() })),
    };
    const config: GhostTextConfig = {
      settings: {
        enabled: true,
        debounceMs: 0,
        latencyBudgetMs: 800,
        maxTokens: 64,
      },
      availability: { available: true, reason: null },
      endpoint: { complete },
    };
    const installed = installGhostTextProvider(registry, config);
    expect(installed).not.toBeNull();
    expect(registry.registerInlineCompletionsProvider).toHaveBeenCalledWith(
      "*",
      expect.any(Object),
    );
    const registered = vi.mocked(registry.registerInlineCompletionsProvider).mock
      .calls[0]?.[1];
    const text = "const answer";
    const position = positionAtEnd(text);
    const result = await registered!.provideInlineCompletions(
      fakeModel(text),
      position,
      context,
      fakeToken(),
    );
    expect(result).not.toBeNull();
    const item = result!.items[0]!;
    expect(applyCompletion(text, position, item)).toBe("const answer = 42");
    installed!.dispose();
  });

  it("toggle off disables registration and sends no requests", async () => {
    const complete = vi.fn(async () => ({ text: " = 42" }));
    const registry: InlineCompletionsRegistry = {
      registerInlineCompletionsProvider: vi.fn(() => ({ dispose: vi.fn() })),
    };
    const installed = installGhostTextProvider(registry, {
      settings: {
        enabled: false,
        debounceMs: 0,
        latencyBudgetMs: 800,
        maxTokens: 64,
      },
      availability: { available: false, reason: "disabled" },
      endpoint: { complete },
    });
    expect(installed).toBeNull();
    expect(registry.registerInlineCompletionsProvider).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("debounces rapid typing so only the latest request is sent", async () => {
    const complete = vi.fn(async (request: { prefix: string }) => ({
      text: request.prefix.endsWith("answer") ? "swer" : "!",
    }));
    const { provider, dispose } = createGhostTextProvider({
      endpoint: { complete },
      debounceMs: 40,
      latencyBudgetMs: 800,
    });
    const firstToken = fakeToken();
    const first = provider.provideInlineCompletions(
      fakeModel("const an"),
      positionAtEnd("const an"),
      context,
      firstToken,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = provider.provideInlineCompletions(
      fakeModel("const answer"),
      positionAtEnd("const answer"),
      context,
      fakeToken(),
    );
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toBeNull();
    expect(secondResult?.items[0]?.insertText).toBe("swer");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      prefix: "const answer",
    });
    dispose();
  });

  it("cancels stale requests and ignores late responses", async () => {
    let firstSignal: AbortSignal | undefined;
    let releaseFirst: ((value: { text: string }) => void) | undefined;
    const complete = vi.fn(
      (request: { prefix: string }, options?: { signal?: AbortSignal }) => {
        if (request.prefix.endsWith("old")) {
          firstSignal = options?.signal;
          return new Promise<{ text: string }>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve({ text: "new" });
      },
    );
    const { provider, dispose } = createGhostTextProvider({
      endpoint: { complete },
      debounceMs: 0,
      latencyBudgetMs: 800,
    });
    const firstToken = fakeToken();
    const first = provider.provideInlineCompletions(
      fakeModel("const old"),
      positionAtEnd("const old"),
      context,
      firstToken,
    );
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    firstToken.cancel();
    const firstResult = await first;
    expect(firstResult).toBeNull();
    expect(firstSignal?.aborted).toBe(true);
    releaseFirst?.({ text: "late" });

    const secondResult = await provider.provideInlineCompletions(
      fakeModel("const fresh"),
      positionAtEnd("const fresh"),
      context,
      fakeToken(),
    );
    expect(secondResult?.items[0]?.insertText).toBe("new");
    dispose();
  });

  it("drops a request that exceeds the latency budget", async () => {
    let signal: AbortSignal | undefined;
    const endpoint: CompletionEndpoint = {
      complete: (_request, options) => {
        signal = options?.signal;
        return new Promise(() => undefined);
      },
    };
    const { provider, dispose } = createGhostTextProvider({
      endpoint,
      debounceMs: 0,
      latencyBudgetMs: 100,
    });
    const started = Date.now();
    const result = await provider.provideInlineCompletions(
      fakeModel("const answer"),
      positionAtEnd("const answer"),
      context,
      fakeToken(),
    );
    const elapsed = Date.now() - started;
    expect(result).toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(600);
    dispose();
  });
});
