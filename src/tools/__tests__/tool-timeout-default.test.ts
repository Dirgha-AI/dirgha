/**
 * Per-tool timeout default (D-03).
 *
 * A tool that declares no timeout of its own must be cut off by the executor
 * after DEFAULT_TOOL_TIMEOUT_MS (120 s) with a clear timeout error, so a
 * hung tool (an npx install, a stuck network call) cannot stall a run.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCall, ToolResult } from "../../kernel/types.js";
import type { PermissionEngine } from "../permission.js";
import { createToolExecutor, DEFAULT_TOOL_TIMEOUT_MS } from "../exec.js";
import { createToolRegistry, type Tool } from "../registry.js";

const permissive: PermissionEngine = {
  check: () => ({ allowed: true, reason: "test allow", requiresApproval: false }),
};

function executorFor(tool: Tool) {
  return createToolExecutor({
    registry: createToolRegistry([tool]),
    cwd: "/test/workspace",
    env: {},
    sessionId: "session-timeout-test",
    permission: permissive,
    // In-memory audit so the call reaches the tool under fake timers
    // (a real events.jsonl write depends on the event loop, not on timers).
    decisionAudit: { record: async () => {} },
  });
}

function neverResolves(): Tool {
  return {
    name: "hung_tool",
    description: "never returns",
    inputSchema: { type: "object", properties: {} },
    execute: () => new Promise<ToolResult>(() => {}),
  };
}

const call: ToolCall = { id: "call-timeout-1", name: "hung_tool", input: {} };

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** Advances fake time in small steps until the call settles or `limitMs` passes. */
async function advanceUntilSettled(
  pending: Promise<ToolResult>,
  limitMs: number,
): Promise<{ settled: boolean; elapsed: number }> {
  let settled = false;
  let elapsed = 0;
  pending.then(() => {
    settled = true;
  });
  const step = 1_000;
  while (!settled && elapsed < limitMs) {
    await vi.advanceTimersByTimeAsync(step);
    elapsed += step;
  }
  await flush();
  return { settled, elapsed };
}

describe("per-tool timeout default", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is 120 s", () => {
    expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(120_000);
  });

  it("aborts a hung tool that declares no timeout, with a clear timeout error", async () => {
    vi.useFakeTimers();
    const pending = executorFor(neverResolves()).execute(
      call,
      new AbortController().signal,
    );

    const { settled, elapsed } = await advanceUntilSettled(
      pending,
      DEFAULT_TOOL_TIMEOUT_MS + 5_000,
    );
    const result = await pending;

    expect(settled).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(DEFAULT_TOOL_TIMEOUT_MS);
    expect(result.isError).toBe(true);
    expect(result.error?.kind).toBe("timeout");
    expect(result.error?.message).toContain(
      'Tool "hung_tool" did not settle after its 120000ms timeout.',
    );
  });

  it("keeps a tool's own timeout instead of the default", async () => {
    vi.useFakeTimers();
    const tool: Tool = { ...neverResolves(), name: "short_tool", timeoutMs: 5_000 };
    const pending = executorFor(tool).execute(
      { id: "call-timeout-2", name: "short_tool", input: {} },
      new AbortController().signal,
    );

    const { settled, elapsed } = await advanceUntilSettled(pending, 30_000);
    const result = await pending;

    expect(settled).toBe(true);
    expect(elapsed).toBeLessThan(DEFAULT_TOOL_TIMEOUT_MS);
    expect(result.isError).toBe(true);
    expect(result.error?.kind).toBe("timeout");
    expect(result.error?.message).toContain(
      'Tool "short_tool" did not settle after its 5000ms timeout.',
    );
  });
});
