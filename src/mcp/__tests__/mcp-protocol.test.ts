/**
 * M-10: server instructions, elicitation handling, the 2026-07-28 protocol
 * probe and the shared client pool.
 */

import { describe, expect, it } from "vitest";
import { DefaultMcpClient, McpClientPool, PROBE_PROTOCOL_VERSION } from "../client.js";
import { ScriptedTransport } from "./fake-transport.js";

describe("MCP protocol probe, instructions, elicitation and pool (M-10)", () => {
  it("probes 2026-07-28, negotiates the server's version and keeps its instructions", async () => {
    const transport = new ScriptedTransport((msg, reply) => {
      if (msg.method === "initialize") {
        reply({
          protocolVersion: "2024-11-05",
          serverInfo: { name: "demo", version: "1.2.3" },
          capabilities: { tools: {} },
          instructions: "Call the search tool first.",
        });
      }
    });
    const client = new DefaultMcpClient(transport);
    await client.initialize();
    expect(transport.sent[0]!.params).toMatchObject({ protocolVersion: PROBE_PROTOCOL_VERSION });
    expect(PROBE_PROTOCOL_VERSION).toBe("2026-07-28");
    expect(client.negotiatedProtocolVersion).toBe("2024-11-05");
    expect(client.serverInstructions).toBe("Call the search tool first.");
  });

  it("answers an elicitation request with the registered handler", async () => {
    let seen: unknown;
    const transport = new ScriptedTransport();
    const client = new DefaultMcpClient(transport, {
      onElicit: (req) => {
        seen = req;
        return { action: "accept", content: { confirm: "yes" } };
      },
    });
    transport.inject({
      jsonrpc: "2.0",
      id: 41,
      method: "elicitation/create",
      params: { message: "Confirm the deploy?", requestedSchema: { type: "object" } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toMatchObject({ message: "Confirm the deploy?" });
    expect(transport.sent).toContainEqual({
      jsonrpc: "2.0",
      id: 41,
      result: { action: "accept", content: { confirm: "yes" } },
    });
    void client;
  });

  it("declines elicitation when no handler is registered and refuses unknown requests", async () => {
    const transport = new ScriptedTransport();
    new DefaultMcpClient(transport);
    transport.inject({ jsonrpc: "2.0", id: 7, method: "elicitation/create", params: {} });
    transport.inject({ jsonrpc: "2.0", id: 8, method: "sampling/createMessage", params: {} });
    await new Promise((resolve) => setImmediate(resolve));
    expect(transport.sent).toContainEqual({ jsonrpc: "2.0", id: 7, result: { action: "decline" } });
    expect(transport.sent.find((m) => m.id === 8)?.error).toMatchObject({ code: -32601 });
  });

  it("the pool registers, lists, shares tools and closes clients", async () => {
    const pool = new McpClientPool();
    let closed = 0;
    const transport = new ScriptedTransport();
    const client = new DefaultMcpClient(transport);
    const originalClose = client.close.bind(client);
    client.close = async () => {
      closed += 1;
      await originalClose();
    };
    pool.register("demo", client, [{ name: "t", inputSchema: {} }]);
    expect(pool.names()).toEqual(["demo"]);
    expect(pool.get("demo")).toBe(client);
    expect(pool.tools("demo")).toHaveLength(1);
    expect(await pool.close("nope")).toBe(false);
    await pool.closeAll();
    expect(closed).toBe(1);
    expect(pool.names()).toEqual([]);
  });
});
