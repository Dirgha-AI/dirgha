/**
 * `dirgha mcp serve` entry point: the local tool registry is bridged to
 * MCP tools and served over stdio; a fixture client round-trips
 * initialize, resources and tools/call through stream framing.
 */
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { serveDirghaMcp } from "../mcp.js";
import { createToolRegistry } from "../../../tools/registry.js";

async function rpc(
  input: PassThrough,
  output: PassThrough,
  chunk: string[],
): Promise<Array<{ id: number; result?: unknown; error?: unknown }>> {
  const lines: string[] = [];
  const onData = (buf: Buffer) => lines.push(...buf.toString("utf8").split("\n"));
  output.on("data", onData);
  for (const line of chunk) input.write(`${line}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  output.off("data", onData);
  return lines
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { id: number; result?: unknown; error?: unknown });
}

describe("dirgha mcp serve", () => {
  it("exposes the injected tool registry and workspace resource over stdio", async () => {
    const registry = createToolRegistry([
      {
        name: "echo_tool",
        description: "Echo input text",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        async execute(args) {
          return { content: String((args as { text?: string }).text ?? "") };
        },
      },
    ]);
    const input = new PassThrough();
    const output = new PassThrough();
    const handle = serveDirghaMcp({
      cwd: "/tmp/dirgha-mcp-test",
      input,
      output,
      registry,
      toolContext: { sessionId: "test-session" },
    });

    const initialized = await rpc(input, output, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    ]);
    expect(initialized[0]!.result).toMatchObject({
      serverInfo: { name: "dirgha" },
      capabilities: { tools: {}, resources: {} },
    });

    const expectedTools = [
      "echo_tool",
      "dirgha_work_list",
      "dirgha_work_show",
      "dirgha_work_new",
      "dirgha_work_update",
      "dirgha_work_comment",
      "dirgha_work_decide",
      "dirgha_receipt_verify",
      "dirgha_merge_check",
    ];

    const tools = await rpc(input, output, [
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ]);
    expect(
      (tools[0]!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
    ).toEqual(expectedTools);

    const called = await rpc(input, output, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo_tool", arguments: { text: "hi mcp" } },
      }),
    ]);
    expect(called[0]!.result).toEqual({
      content: [{ type: "text", text: "hi mcp" }],
      isError: false,
    });

    const read = await rpc(input, output, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "dirgha://workspace" },
      }),
    ]);
    const contents = (read[0]!.result as { contents: Array<{ text: string }> }).contents;
    const workspace = JSON.parse(contents[0]!.text) as {
      cwd: string;
      sessionId: string;
      tools: string[];
    };
    expect(workspace).toMatchObject({
      cwd: "/tmp/dirgha-mcp-test",
      sessionId: "test-session",
      tools: expectedTools,
    });

    const closed = new Promise<void>((resolve) => {
      handle.transport.onClose(() => resolve());
    });
    input.end();
    await closed;
    await handle.close();
  });

  it("prints help inertly and rejects unknown operations", async () => {
    const { mcpSubcommand } = await import("../mcp.js");
    expect(mcpSubcommand.name).toBe("mcp");
    // Unknown op path writes usage and returns 1 without binding stdio.
    expect(await mcpSubcommand.run(["wat"], { cwd: process.cwd() })).toBe(1);
    expect(await mcpSubcommand.run(["--help"], { cwd: process.cwd() })).toBe(0);
  });
});
