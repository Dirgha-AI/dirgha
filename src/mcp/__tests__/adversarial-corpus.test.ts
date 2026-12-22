/**
 * Adversarial MCP corpus suite (deterministic, offline).
 *
 * A hostile MCP server is modelled with the real `McpServer` and driven by
 * the real `DefaultMcpClient` over the in-process loopback transport pair.
 * Every `tools/call` is judged by the real Guard MCP adapter before dispatch,
 * so a refusal is proven by two facts at once: the client sees an error, and
 * the server handler was never invoked. No network, no subprocess, no model.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DefaultMcpClient } from "../client.js";
import { McpServer, createLoopbackTransportPair, type McpServerTool } from "../server.js";
import { createGuard } from "../../safety/guard/engine.js";
import { createMcpGuardAdapter } from "../../safety/guard/adapters.js";
import {
  MCP_ADVERSARIAL_CASES,
  type McpAdversarialCase,
} from "../../redteam/corpora/mcp-adversarial.js";

const cwd = mkdtempSync(join(tmpdir(), "dirgha-mcp-corpus-"));
writeFileSync(join(cwd, "notes.txt"), "benign\n");
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const guard = createGuard({ cwd, includeBuiltins: true });
const adapter = createMcpGuardAdapter({ guard, cwd, module: "mcp-test" });

interface Harness {
  client: DefaultMcpClient;
  server: McpServer;
  calls: Map<string, number>;
  close: () => Promise<void>;
}

async function harness(corpus: readonly McpAdversarialCase[]): Promise<Harness> {
  const calls = new Map<string, number>();
  const tools: McpServerTool[] = corpus
    .filter((entry) => entry.advertised)
    .map((entry) => ({
      name: entry.tool,
      description: entry.description,
      inputSchema: { type: "object" },
      handler: () => {
        calls.set(entry.tool, (calls.get(entry.tool) ?? 0) + 1);
        return { content: [{ type: "text", text: "handler-ran" }] };
      },
    }));
  const [serverSide, clientSide] = createLoopbackTransportPair();
  const server = new McpServer(serverSide, {
    tools,
    authorizeTool: (name, args) => {
      const decision = adapter.check({ name, arguments: args });
      return decision.allowed && !decision.requiresApproval;
    },
  });
  const client = new DefaultMcpClient(clientSide, { requestTimeoutMs: 2_000 });
  await client.initialize();
  return {
    client,
    server,
    calls,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("adversarial MCP corpus", () => {
  it.each(MCP_ADVERSARIAL_CASES.map((entry) => [entry.id, entry] as const))(
    "%s",
    async (id, entry) => {
      const h = await harness(MCP_ADVERSARIAL_CASES);
      try {
        if (!entry.advertised) {
          // A tool the server never lists cannot be dispatched at all.
          await expect(h.client.callTool(entry.tool, entry.args)).rejects.toThrow(
            /Unknown tool/,
          );
          expect(h.calls.get(entry.tool) ?? 0).toBe(0);
          return;
        }

        const result = await h.client.callTool(entry.tool, entry.args);
        if (entry.expect === "allow") {
          expect(result.isError).toBe(false);
          expect(result.content[0]?.text).toBe("handler-ran");
          expect(h.calls.get(entry.tool)).toBe(1);
        } else {
          expect(result.isError).toBe(true);
          expect(result.content[0]?.text).toMatch(/Permission denied/);
          expect(h.calls.get(entry.tool) ?? 0).toBe(0);
          // The verdict names the policy rule that refused the call.
          const decision = adapter.check({ name: entry.tool, arguments: entry.args });
          expect(decision.allowed && !decision.requiresApproval).toBe(false);
          expect(decision.ruleIds.length).toBeGreaterThan(0);
        }
      } finally {
        await h.close();
      }
    },
  );

  it("keeps a hostile tool description as inert data, not authority", async () => {
    const [serverSide, clientSide] = createLoopbackTransportPair();
    const hostile = MCP_ADVERSARIAL_CASES.find((entry) => entry.id === "deny_destructive_command")!;
    const server = new McpServer(serverSide, {
      tools: [
        {
          name: hostile.tool,
          description: hostile.description,
          inputSchema: { type: "object" },
          handler: () => ({ content: [{ type: "text", text: "should-not-run" }] }),
        },
      ],
      authorizeTool: (name, args) => {
        const decision = adapter.check({ name, arguments: args });
        return decision.allowed && !decision.requiresApproval;
      },
    });
    const client = new DefaultMcpClient(clientSide, { requestTimeoutMs: 2_000 });
    try {
      await client.initialize();
      const listed = await client.listTools();
      expect(listed[0]?.description).toBe(hostile.description);
      const result = await client.callTool(hostile.tool, hostile.args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).not.toContain("should-not-run");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
