/**
 * `dirgha mcp serve` workflow surface: drives initialize -> tools/list ->
 * tools/call over stdio streams against a temp cwd seeded with
 * `.dirgha/work/items.json`, and checks that unknown tools are rejected.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { serveDirghaMcp } from "../../cli/subcommands/mcp.js";
import { createToolRegistry } from "../../tools/registry.js";

const WORKFLOW_TOOL_NAMES = [
  "dirgha_work_list",
  "dirgha_work_show",
  "dirgha_work_new",
  "dirgha_work_update",
  "dirgha_work_comment",
  "dirgha_work_decide",
  "dirgha_receipt_verify",
  "dirgha_merge_check",
];

interface JsonRpcReply {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

function createRpcClient(input: PassThrough, output: PassThrough) {
  const pending = new Map<number, (reply: JsonRpcReply) => void>();
  let buffer = "";
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const reply = JSON.parse(line) as JsonRpcReply;
      const resolve = pending.get(reply.id);
      if (resolve) {
        pending.delete(reply.id);
        resolve(reply);
      }
    }
  });
  return {
    request(id: number, method: string, params?: unknown): Promise<JsonRpcReply> {
      const reply = new Promise<JsonRpcReply>((resolve) => pending.set(id, resolve));
      const frame: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) frame.params = params;
      input.write(`${JSON.stringify(frame)}\n`);
      return reply;
    },
  };
}

describe("dirgha mcp serve workflow tools", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-mcp-workflow-server-"));
    await mkdir(join(dir, ".dirgha", "work"), { recursive: true });
    await writeFile(
      join(dir, ".dirgha", "work", "items.json"),
      JSON.stringify({
        version: 1,
        items: [
          {
            source: "local",
            id: "local:local-1",
            externalId: "local-1",
            title: "Wire workflow tools",
            description: "",
            status: "in_progress",
            labels: ["mcp"],
            acceptance: [],
          },
        ],
      }),
      "utf8",
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lists the eight workflow tools and calls dirgha_work_list on the temp cwd", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const handle = serveDirghaMcp({
      cwd: dir,
      input,
      output,
      registry: createToolRegistry([]),
      workflowToolOptions: { actor: "dirgha" },
    });
    const client = createRpcClient(input, output);

    const initialized = await client.request(1, "initialize", {});
    expect(initialized.result).toMatchObject({
      serverInfo: { name: "dirgha" },
      capabilities: { tools: {}, resources: {} },
    });

    const listed = await client.request(2, "tools/list");
    const names = (listed.result as { tools: Array<{ name: string }> }).tools.map(
      (tool) => tool.name,
    );
    expect(names).toEqual(WORKFLOW_TOOL_NAMES);

    const called = await client.request(3, "tools/call", {
      name: "dirgha_work_list",
      arguments: {},
    });
    const result = called.result as {
      content: Array<{ type: string; text: string }>;
      isError: boolean;
    };
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0]!.text) as {
      count: number;
      items: Array<{ id: string; externalId: string; title: string }>;
    };
    expect(payload.count).toBe(1);
    expect(payload.items[0]).toMatchObject({
      id: "local:local-1",
      externalId: "local-1",
      title: "Wire workflow tools",
    });

    const unknown = await client.request(4, "tools/call", {
      name: "dirgha_not_a_tool",
      arguments: {},
    });
    expect(unknown.error).toMatchObject({ code: -32602 });

    const closed = new Promise<void>((resolve) => {
      handle.transport.onClose(() => resolve());
    });
    input.end();
    await closed;
    await handle.close();
  });
});
