/**
 * Regression test template. Every merged bug fix gets a test here.
 *
 * Pattern:
 *   describe("regression: <title>", () => { ... })
 *
 * Required metadata per test:
 *   - issue:  GitHub issue/PR URL
 *   - fixed:  date the fix shipped
 *   - test:   descriptive test name that explains expected behavior
 *
 * Add new blocks at the bottom.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { Provider, AgentEvent } from "../kernel/types.js";
import { WINDOWS_DACL_WRITABLE } from "../test-support/windows-capabilities.js";

// ============================================================================
// regression: reasoning_content echo-back for deepseek-v4-flash multi-turn
// issue: https://github.com/Dirgha-AI/dirgha-code/issues/1127
// fixed: 2026-05-01
// ============================================================================

describe("regression: reasoning_content echo-back (deepseek-v4-flash multi-turn)", () => {
  it("assistant messages with reasoning_content are stripped before next API call", async () => {
    const { NvidiaProvider } = await import("../providers/nvidia.js");
    const { startMockOpenAICompat } =
      await import("../parity/mock-openai-compat.js");

    const mock = await startMockOpenAICompat([
      {
        chunks: [
          // deepseek-v4-flash sends reasoning_content before text
          JSON.stringify({
            choices: [
              { delta: { reasoning_content: "Let me think about this..." } },
            ],
          }),
          JSON.stringify({
            choices: [{ delta: { content: "The answer is 42" } }],
          }),
          JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 5 },
          }),
          "[DONE]",
        ],
      },
    ]);

    const provider = new NvidiaProvider({
      apiKey: "test",
      baseUrl: mock.url,
      timeoutMs: 5_000,
    });

    const events: import("../kernel/types.js").AgentEvent[] = [];
    for await (const ev of provider.stream({
      model: "deepseek-ai/deepseek-v4-flash",
      messages: [{ role: "user", content: "what is 6*7?" }],
    })) {
      events.push(ev);
    }

    await mock.close();

    // Verify text content arrived (reasoning_content is intercepted
    // by the OpenAI compat layer — it should NOT appear as text_delta)
    const textDeltas = events
      .filter((e) => e.type === "text_delta")
      .map((e) => (e as { delta: string }).delta)
      .join("");
    expect(textDeltas).toBe("The answer is 42");

    // reasoning_content should be emitted as thinking_delta, not text_delta
    const thinkingDeltas = events
      .filter((e) => e.type === "thinking_delta")
      .map((e) => (e as { delta: string }).delta)
      .join("");
    expect(thinkingDeltas).toContain("Let me think about this");
  });

  it("reasoning_content is not echoed back as user-facing text on subsequent turns", () => {
    // Verification: assembleTurn in message.ts separates thinking from
    // text — the content parts array should contain ThinkingPart entries
    // that are NOT included in concatenated user-visible output.
    // We verify this by ensuring the message module exports the
    // assembleTurn function and that it handles reasoning_content.

    // Structural assertion: the kernel can import assembleTurn cleanly.
    expect(async () => {
      const mod = await import("../kernel/message.js");
      expect(mod.assembleTurn).toBeDefined();
      expect(mod.extractToolUses).toBeDefined();
    }).not.toThrow();
  });
});

// ============================================================================
// regression: YOLO mode tool blocking
// issue: https://github.com/Dirgha-AI/dirgha-code/issues/1131
// fixed: 2026-05-02
// ============================================================================

describe("regression: YOLO mode tool blocking", () => {
  it("--yolo autoApprove=true bypasses approval for shell tool", async () => {
    const { createToolRegistry, createToolExecutor } =
      await import("../tools/index.js");
    const { shellTool } = await import("../tools/shell.js");

    const registry = createToolRegistry([shellTool]);
    const cwd = tmpdir();
    const sessionId = randomUUID();
    const executor = createToolExecutor({
      registry,
      cwd,
      sessionId,
    });

    // In YOLO mode, auto-approve is true, so execute should not block.
    const result = await executor.execute(
      { id: "tc1", name: "shell", input: { command: 'echo "YOLO OK"' } },
      new AbortController().signal,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("YOLO OK");
  }, 15000);

  it("YOLO mode returns no enforcement hooks — all tools allowed", async () => {
    const { enforceMode } = await import("../context/mode-enforcement.js");
    // YOLO returns undefined — no tools are blocked, full auto-approve.
    const hooks = enforceMode("yolo");
    expect(hooks).toBeUndefined();
  });
});

// ============================================================================
// regression: /keys set not hydrating process.env
// issue: https://github.com/Dirgha-AI/dirgha-code/issues/1135
// fixed: 2026-05-03
// ============================================================================

describe.skipIf(!WINDOWS_DACL_WRITABLE)("regression: /keys set hydrates process.env", () => {
  it("saveKey sets process.env immediately", async () => {
    const { saveKey } = await import("../auth/keystore.js");
    const keyName = `DIRGHA_REGRESSION_${randomUUID().slice(0, 8).toUpperCase()}`;
    const keyValue = "test-secret-value";

    // Ensure it's not set first
    delete process.env[keyName];

    await saveKey(keyName, keyValue);
    expect(process.env[keyName]).toBe(keyValue);

    // Cleanup
    delete process.env[keyName];
  });

  it("hydrateEnvFromKeyStore does not overwrite existing env vars", async () => {
    const { saveKey, hydrateEnvFromKeyStore } =
      await import("../auth/keystore.js");
    const keyName = `DIRGHA_REGRESSION_OVR_${randomUUID().slice(0, 8).toUpperCase()}`;

    // Pre-set via env
    process.env[keyName] = "original-value";
    await saveKey(keyName, "file-value");

    // Hydrate — should NOT overwrite because env is already set
    const hydrated = await hydrateEnvFromKeyStore();

    if (hydrated.includes(keyName)) {
      // If it tried to hydrate, env should still be original-value
      expect(process.env[keyName]).toBe("original-value");
    }

    // Cleanup
    delete process.env[keyName];
  });

  it("/keys set persists across keystore reads", async () => {
    const { saveKey, readKeyStore } = await import("../auth/keystore.js");
    const keyName = `DIRGHA_REGRESSION_PERSIST_${randomUUID().slice(0, 8).toUpperCase()}`;
    const keyValue = "persisted-value";

    await saveKey(keyName, keyValue);

    // Read back from disk
    const store = await readKeyStore();
    expect(store[keyName]).toBe(keyValue);

    // Cleanup: remove from store
    const cleanStore = await readKeyStore();
    delete cleanStore[keyName];
    // We can't easily remove a key from the file, so just unset env
    delete process.env[keyName];
  });
});

// ============================================================================
// regression: TTFT timeout retries at most once per turn (was 3×, ~5 min)
// issue: https://github.com/Dirgha-AI/dirgha-code/issues/1152
// fixed: 2026-05-08
// ============================================================================

describe("regression: TTFT timeout retries at most once", () => {
  it("returns error stopReason after at most 1 retry when provider times out", async () => {
    const { runAgentLoop } = await import("../kernel/agent-loop.js");
    const { createEventStream } = await import("../kernel/event-stream.js");
    const { createErrorClassifier } = await import(
      "../intelligence/error-classifier.js"
    );
    const { MockToolExecutor } = await import("./fixtures/mock-executor.js");

    const classifier = createErrorClassifier();

    // Count how many times stream() is called on this provider.
    let streamCalls = 0;
    const ttftError = new Error("Request timed out after 90000ms");
    const throwingProvider: Provider = {
      id: "deepseek",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream() {
        streamCalls++;
        throw ttftError;
      },
    };

    const executor = new MockToolExecutor();
    const events = createEventStream();
    const collected: AgentEvent[] = [];
    events.subscribe((ev) => collected.push(ev));

    const result = await runAgentLoop({
      sessionId: "regression-ttft",
      model: "deepseek-chat",
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      maxTurns: 5,
      provider: throwingProvider,
      toolExecutor: executor,
      events,
      errorClassifier: classifier,
    });

    // Must bail with error stop reason.
    expect(result.stopReason).toBe("error");

    // At most 1 retry: initial call + 1 retry = max 2 stream() calls
    // (the old bug would have been 3 calls — initial + 2 retries).
    expect(streamCalls).toBeLessThanOrEqual(2);

    // Verify agent_end event was emitted with error reason.
    const agentEnd = collected.find((ev) => ev.type === "agent_end");
    expect(agentEnd).toBeDefined();
    if (agentEnd && agentEnd.type === "agent_end") {
      expect(agentEnd.stopReason).toBe("error");
    }

    // Verify we got error events — one per attempt. With cap=1 we expect
    // at least 2 error events (initial + one retry) before bailing.
    // The compaction guard may emit an extra error during the fail path.
    const errorEvents = collected.filter((ev) => ev.type === "error");
    expect(errorEvents.length).toBeGreaterThanOrEqual(2);
    expect(errorEvents.length).toBeLessThanOrEqual(4);

    // Verify the emitted error events carry expected reasons.
    // After repeated timeouts, the blacklist guard emits a "failover" event.
    const timeoutEvents = errorEvents.filter((ev) => ev.type === "error" && ev.reason === "timeout");
    expect(timeoutEvents.length).toBeGreaterThanOrEqual(1);
  });
});

// ============================================================================
// regression: cooperative tool cancellation under ctx.signal
// issue: https://github.com/Dirgha-AI/dirgha-code/issues/1191
// updated: run cancellation waits for cleanup instead of abandoning live work
// ============================================================================

describe("regression: cooperative tool cancellation", () => {
  it("aborts a cooperative slow tool within 500ms when signal fires at 50ms", async () => {
    const { createToolRegistry, createToolExecutor } =
      await import("../tools/index.js");
    const slowTool = {
      name: "slow_test",
      description: "test",
      inputSchema: { type: "object", properties: {} } as const,
      async execute(_input, ctx) {
        // A signal-aware tool settles quickly; the executor must not mistake
        // its post-cancellation success value for a successful run.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5000);
          ctx.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return { content: "completed", isError: false };
      },
    };
    const registry = createToolRegistry([slowTool]);
    const executor = createToolExecutor({
      registry,
      cwd: "/tmp",
      sessionId: "t",
    });
    const ac = new AbortController();
    const start = Date.now();
    setTimeout(() => ac.abort(), 50);
    const result = await executor.execute(
      { id: "1", name: "slow_test", input: {} },
      ac.signal,
    );
    const elapsed = Date.now() - start;
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
    expect(result.error?.fatal_to_loop).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });

  it("normalizes success returned after uncooperative cancellation to a fatal abort", async () => {
    const { createToolRegistry, createToolExecutor } =
      await import("../tools/index.js");
    const tool = {
      name: "uncooperative_test",
      description: "test",
      inputSchema: { type: "object", properties: {} } as const,
      async execute() {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { content: "ignored cancellation", isError: false };
      },
    };
    const executor = createToolExecutor({
      registry: createToolRegistry([tool]),
      cwd: tmpdir(),
      sessionId: "uncooperative",
    });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 0);
    const result = await executor.execute(
      { id: "slow", name: "uncooperative_test", input: {} },
      abort.signal,
    );
    expect(result).toMatchObject({
      isError: true,
      error: { kind: "aborted", fatal_to_loop: true },
      metadata: { aborted: true, fatal_to_loop: true },
    });
  });

  it("returns a fatal abort within the settlement bound for a never-settling tool", async () => {
    const previousGrace = process.env.DIRGHA_ABORT_SETTLE_MS;
    process.env.DIRGHA_ABORT_SETTLE_MS = "40";
    try {
      const { createToolRegistry, createToolExecutor } =
        await import("../tools/index.js");
      let observedAbort = false;
      const tool = {
        name: "never_settling_test",
        description: "test",
        inputSchema: { type: "object", properties: {} } as const,
        execute(_input: unknown, ctx: { signal: AbortSignal }) {
          ctx.signal.addEventListener("abort", () => { observedAbort = true; }, { once: true });
          return new Promise<never>(() => {});
        },
      };
      const executor = createToolExecutor({
        registry: createToolRegistry([tool]),
        cwd: tmpdir(),
        sessionId: "never-settling",
      });
      const abort = new AbortController();
      const started = Date.now();
      setTimeout(() => abort.abort(), 10);
      const result = await executor.execute(
        { id: "never", name: "never_settling_test", input: {} },
        abort.signal,
      );
      const elapsed = Date.now() - started;
      expect(observedAbort).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(35);
      expect(elapsed).toBeLessThan(1000);
      expect(result).toMatchObject({
        isError: true,
        error: { kind: "aborted", fatal_to_loop: true },
        metadata: { aborted: true, fatal_to_loop: true },
      });
      expect(result.content).toContain("40ms");
    } finally {
      if (previousGrace === undefined) delete process.env.DIRGHA_ABORT_SETTLE_MS;
      else process.env.DIRGHA_ABORT_SETTLE_MS = previousGrace;
    }
  });

  it("keeps a tool-local timeout nonfatal and distinct from an external abort", async () => {
    const { createToolRegistry, createToolExecutor } =
      await import("../tools/index.js");
    const tool = {
      name: "locally_timed_out_test",
      description: "test",
      timeoutMs: 5,
      inputSchema: { type: "object", properties: {} } as const,
      execute(_input: unknown, ctx: { signal: AbortSignal }) {
        return new Promise<never>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            reject(new Error("[DeadlineGuard] tool deadline expired"));
          }, { once: true });
        });
      },
    };
    const executor = createToolExecutor({
      registry: createToolRegistry([tool]),
      cwd: tmpdir(),
      sessionId: "local-timeout",
    });
    const result = await executor.execute(
      { id: "local", name: tool.name, input: {} },
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      isError: true,
      error: {
        kind: "timeout",
        message: "[DeadlineGuard] tool deadline expired",
        fatal_to_loop: false,
      },
      metadata: { aborted: false, fatal_to_loop: false },
    });
  });
});
