/**
 * P0-4: the Savvy receipt hash must not stay buried in free text. The MCP
 * bridge lifts the 64-hex digest into ToolResult.metadata, the executor's
 * wrapLegacyResult/distillToolResult pass it through, and the agent loop's
 * tool_exec_end event carries it into the trace (JSON event stream and any
 * consumer that reads the event metadata).
 */
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendAudit } from "../../audit/writer.js";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { createEventStream } from "../../kernel/event-stream.js";
import type { AgentEvent, ToolCall } from "../../kernel/types.js";
import { createToolExecutor } from "../../tools/exec.js";
import { createToolRegistry, type Tool, type ToolContext } from "../../tools/registry.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import type { McpClient } from "../client.js";
import { bridgeMcpTools } from "../tool-bridge.js";

const RECEIPT_HASH = "0123456789abcdef".repeat(4); // exactly 64 lowercase hex

function stubClient(text: string): McpClient {
  return {
    initialize: async () => ({
      protocolVersion: "2024-11-05",
      serverInfo: { name: "savvy", version: "0.0.0" },
      capabilities: {},
    }),
    listTools: async () => [
      { name: "act", description: "run an action", inputSchema: { type: "object" } },
    ],
    callTool: async () => ({ content: [{ type: "text", text }] }),
    close: async () => {},
  };
}

async function bridgedTool(text: string): Promise<Tool> {
  const tools = await bridgeMcpTools(stubClient(text), { serverName: "savvy" });
  const tool = tools[0];
  if (!tool) throw new Error("bridge returned no tools");
  return tool;
}

function ctx(): ToolContext {
  return {
    cwd: process.cwd(),
    env: {},
    sessionId: "test-session",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  };
}

function call(name: string): ToolCall {
  return { id: "call-1", name, input: {} };
}

describe("MCP bridge lifts the Savvy receipt hash", () => {
  it("returns the 64-hex receipt hash as metadata.receiptHash", async () => {
    const tool = await bridgedTool(`ok receipt_hash=${RECEIPT_HASH}`);
    const result = await tool.execute({}, ctx());

    expect(result.isError).toBe(false);
    expect(result.metadata).toEqual({ receiptHash: RECEIPT_HASH });
  });

  it("does not invent a hash when the text has none", async () => {
    const tool = await bridgedTool("ok, no receipt attached");
    const result = await tool.execute({}, ctx());

    expect(result.metadata).toBeUndefined();
  });
});

describe("executor preserves the receipt metadata", () => {
  it("keeps metadata.receiptHash through wrapLegacyResult and distillation", async () => {
    const registry = createToolRegistry([await bridgedTool(`ok receipt_hash=${RECEIPT_HASH}`)]);
    const executor = createToolExecutor({
      registry,
      cwd: process.cwd(),
      sessionId: "test-session",
    });

    const result = await executor.execute(call("savvy_act"), new AbortController().signal);

    expect(result.isError).toBe(false);
    expect(result.metadata).toEqual({ receiptHash: RECEIPT_HASH });
  });
});

async function runBridgedToolThroughLoop(): Promise<
  Extract<AgentEvent, { type: "tool_exec_end" }>
> {
  const registry = createToolRegistry([await bridgedTool(`ok receipt_hash=${RECEIPT_HASH}`)]);
  const executor = createToolExecutor({
    registry,
    cwd: process.cwd(),
    sessionId: "test-session",
  });
  const events = createEventStream();
  const collected: AgentEvent[] = [];
  events.subscribe((ev) => {
    collected.push(ev);
  });

  await runAgentLoop({
    sessionId: "test-session",
    model: "mock-model",
    messages: [{ role: "user", content: "act" }],
    tools: registry.sanitize().definitions,
    maxTurns: 5,
    provider: new MockProvider([
      { type: "tool_use", name: "savvy_act", input: {} },
      { type: "text", content: "done" },
    ]),
    toolExecutor: executor,
    events,
  });

  const end = collected.find(
    (ev): ev is Extract<AgentEvent, { type: "tool_exec_end" }> =>
      ev.type === "tool_exec_end",
  );
  if (!end) throw new Error("no tool_exec_end event emitted");
  return end;
}

describe("receipt hash reaches the trace", () => {
  it("emits tool_exec_end with metadata.receiptHash", async () => {
    const end = await runBridgedToolThroughLoop();
    expect(end.metadata).toEqual({ receiptHash: RECEIPT_HASH });
  });

  it("a subscriber forwarding ev.metadata puts receiptHash in the audit NDJSON line", async () => {
    const ev = await runBridgedToolThroughLoop();
    // Mirrors the tool_exec_end subscriber in src/cli/main.ts and
    // src/cli/interactive.ts.
    await appendAudit({
      kind: "tool",
      actor: "test-session",
      summary: `${ev.id} ${ev.isError ? "error" : "done"} ${ev.durationMs}ms`,
      toolId: ev.id,
      isError: ev.isError,
      durationMs: ev.durationMs,
      ...ev.metadata,
    });

    const ndjson = await readFile(join(homedir(), ".dirgha", "audit", "events.jsonl"), "utf8");
    const last = ndjson.trim().split("\n").at(-1);
    expect(last).toBeDefined();
    expect(JSON.parse(last ?? "{}")).toMatchObject({
      kind: "tool",
      toolId: ev.id,
      receiptHash: RECEIPT_HASH,
    });
  });

  it("appendAudit writes a receiptHash verbatim", async () => {
    await appendAudit({
      kind: "tool",
      actor: "test-session",
      summary: "call-1 done 1ms",
      tool: "savvy_act",
      receiptHash: RECEIPT_HASH,
    });

    const ndjson = await readFile(join(homedir(), ".dirgha", "audit", "events.jsonl"), "utf8");
    const last = ndjson.trim().split("\n").at(-1);
    expect(last).toBeDefined();
    expect(JSON.parse(last ?? "{}")).toMatchObject({
      kind: "tool",
      tool: "savvy_act",
      receiptHash: RECEIPT_HASH,
    });
  });
});
