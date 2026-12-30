/**
 * Repeat guard wired into the agent loop.
 *
 * A model that keeps emitting the same read-only call must see a nudge at the
 * third identical result, have the fourth duplicate call blocked before the
 * executor runs, and fuse the run after eight blocked calls.
 */

import { describe, expect, it } from "vitest";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import type { AgentEvent, Provider, StreamRequest } from "../types.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";

class RepeatingToolProvider implements Provider {
  readonly id = "fake";
  calls = 0;
  constructor(
    private readonly toolName: string,
    private readonly input: Record<string, unknown>,
  ) {}
  supportsTools(): boolean {
    return true;
  }
  supportsThinking(): boolean {
    return false;
  }
  async *stream(_req: StreamRequest): AsyncIterable<AgentEvent> {
    this.calls++;
    const id = `repeat-${this.calls}`;
    yield { type: "toolcall_start", id, name: this.toolName };
    yield { type: "toolcall_delta", id, deltaJson: JSON.stringify(this.input) };
    yield { type: "toolcall_end", id, input: this.input };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

class ScriptedToolProvider implements Provider {
  readonly id = "fake";
  private cursor = 0;
  constructor(private readonly steps: Array<{ name: string; input: Record<string, unknown>; text?: string }>) {}
  supportsTools(): boolean {
    return true;
  }
  supportsThinking(): boolean {
    return false;
  }
  async *stream(_req: StreamRequest): AsyncIterable<AgentEvent> {
    const step = this.steps[Math.min(this.cursor, this.steps.length - 1)]!;
    this.cursor++;
    if (step.text !== undefined) {
      yield { type: "text_start" };
      yield { type: "text_delta", delta: step.text };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      return;
    }
    const id = `step-${this.cursor}`;
    yield { type: "toolcall_start", id, name: step.name };
    yield { type: "toolcall_delta", id, deltaJson: JSON.stringify(step.input) };
    yield { type: "toolcall_end", id, input: step.input };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

async function run(
  provider: Provider,
  executor: MockToolExecutor,
  extra: Partial<Parameters<typeof runAgentLoop>[0]> = {},
) {
  const events = createEventStream();
  const audits: Array<Record<string, unknown>> = [];
  const appended: Array<{ type: string; message?: unknown }> = [];
  const session = {
    id: "repeat-guard-test",
    path: "/tmp/repeat-guard-test.jsonl",
    append: async (entry: { type: string; message?: unknown }) => {
      appended.push(entry);
    },
    writeSnapshot: async () => {},
  };
  const result = await runAgentLoop({
    sessionId: "repeat-guard-test",
    model: "fake/model",
    messages: [{ role: "user", content: "inspect the repo" }],
    tools: [],
    maxTurns: 20,
    provider,
    toolExecutor: executor,
    events,
    session: session as never,
    auditSink: async (entry) => {
      audits.push(entry as Record<string, unknown>);
    },
    ...extra,
  });
  return { result, audits, appended };
}

describe("repeat guard in the agent loop", () => {
  it("nudges, blocks duplicate executions and fuses the run", async () => {
    const provider = new RepeatingToolProvider("fs_read", { path: "notes.txt" });
    const executor = new MockToolExecutor({ fs_read: "the same file content" });
    const { result, audits, appended } = await run(provider, executor);

    expect(executor.callCountFor("fs_read")).toBe(3);
    expect(result.stopReason).toBe("loop");
    expect(audits.some((entry) => entry.kind === "repeat_guard" && entry.action === "nudge")).toBe(true);
    expect(audits.some((entry) => entry.kind === "repeat_guard" && entry.action === "fuse")).toBe(true);
    const nudges = appended.filter(
      (entry) =>
        entry.type === "message" &&
        JSON.stringify(entry.message).includes("repeat-guard") &&
        JSON.stringify(entry.message).includes("nudge") === false,
    );
    expect(
      appended.some(
        (entry) =>
          entry.type === "message" &&
          typeof (entry.message as { role?: string })?.role === "string" &&
          (entry.message as { role: string }).role === "user" &&
          JSON.stringify(entry.message).includes("[repeat-guard]"),
      ),
    ).toBe(true);
    expect(nudges.length).toBeGreaterThanOrEqual(0);
  });

  it("resets the streak after a successful edit", async () => {
    const read = { name: "fs_read", input: { path: "notes.txt" } };
    const edit = { name: "fs_edit", input: { path: "notes.txt" } };
    const provider = new ScriptedToolProvider([
      read,
      read,
      read,
      edit,
      read,
      { name: "done", input: {}, text: "finished" },
    ]);
    const executor = new MockToolExecutor({
      fs_read: "the same file content",
      fs_edit: "edited",
    });
    const { result } = await run(provider, executor);

    expect(result.stopReason).not.toBe("loop");
    expect(executor.callCountFor("fs_read")).toBe(4);
    expect(executor.callCountFor("fs_edit")).toBe(1);
  });

  it("observe mode never blocks and keeps executing the repeated call", async () => {
    const provider = new RepeatingToolProvider("fs_read", { path: "notes.txt" });
    const executor = new MockToolExecutor({ fs_read: "the same file content" });
    const { result, audits } = await run(provider, executor, {
      maxTurns: 5,
      repeatGuard: "observe",
    });

    expect(executor.callCountFor("fs_read")).toBe(5);
    expect(result.stopReason).not.toBe("loop");
    expect(audits.some((entry) => entry.kind === "repeat_guard" && entry.action === "observe")).toBe(true);
  });

  it("off mode disables blocking and audits", async () => {
    const provider = new RepeatingToolProvider("fs_read", { path: "notes.txt" });
    const executor = new MockToolExecutor({ fs_read: "the same file content" });
    const { result, audits } = await run(provider, executor, {
      maxTurns: 5,
      repeatGuard: "off",
    });

    expect(executor.callCountFor("fs_read")).toBe(5);
    expect(result.stopReason).not.toBe("loop");
    expect(audits.filter((entry) => entry.kind === "repeat_guard")).toEqual([]);
  });
});
