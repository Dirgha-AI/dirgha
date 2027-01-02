/* Licensed under the Apache License, Version 2.0. */
import { describe, expect, it } from "vitest";
import { bridgeMcpTools } from "../tool-bridge.js";
import type { McpClient } from "../client.js";
import type { ToolCall } from "../../kernel/types.js";
import { projectMcpTool } from "../discovery.js";
import { serverAllows } from "../discovery-config.js";
import { createHeadlessPermissionEngine } from "../../safety/headless-policy.js";

describe("typed MCP projection", () => {
  it("uses the same concrete name as the real bridge, with an explicit permission boundary", async () => {
    let calls = 0;
    const client = {
      listTools: async () => [{ name: "lookup_price", inputSchema: { type: "object" } }],
      callTool: async () => { calls += 1; return { content: [{ type: "text" as const, text: "done" }] }; },
    } as McpClient;
    const bridged = await bridgeMcpTools(client, { serverName: "shop" });
    const projected = projectMcpTool("shop", { name: "lookup_price", inputSchema: { type: "object" } });
    expect(projected.projectedName).toBe(bridged[0]!.name);
    const call = (name: string): ToolCall => ({
      id: `call-${name}`, name, input: {}, sessionId: "test", timestamp: new Date(),
    });
    expect(createHeadlessPermissionEngine(process.cwd(), {
      extraAllowedTools: [projected.projectedName!],
    }).checkCall(call(projected.projectedName!)).allowed).toBe(true);
    expect(createHeadlessPermissionEngine(process.cwd()).checkCall(call(projected.projectedName!)).allowed).toBe(false);
    // Checking or discovering does not execute a remote tool.
    expect(calls).toBe(0);
  });

  it("keeps a server-prefixed tool name without doubling the prefix", async () => {
    const client = {
      listTools: async () => [{ name: "savvy_policy_check", inputSchema: { type: "object" } }],
      callTool: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
    } as McpClient;
    const bridged = await bridgeMcpTools(client, { serverName: "savvy" });
    expect(bridged[0]!.name).toBe("savvy_policy_check");
    expect(projectMcpTool("savvy", {
      name: "savvy_policy_check",
      inputSchema: { type: "object" },
    }).projectedName).toBe("savvy_policy_check");
    const unprefixed = await bridgeMcpTools(
      {
        listTools: async () => [{ name: "observe", inputSchema: { type: "object" } }],
        callTool: async () => ({ content: [] }),
      } as McpClient,
      { serverName: "savvy" },
    );
    expect(unprefixed[0]!.name).toBe("savvy_observe");
  });

  it("projects bridge names without widening exact-name tool permissions", () => {
    const forged = projectMcpTool("tools", { name: "_fs_read", inputSchema: { type: "object" } });
    expect(forged.projectedName).toBe("tools__fs_read");
    const actual = projectMcpTool("shop", { name: "lookup", inputSchema: { type: "object" } });
    expect(serverAllows({ command: "not-executed", name: "tools", allowedToolNames: [forged.projectedName!] }, "_fs_read")).toBe(true);
    // A configured bridge name does not enable an unrelated bridge name.
    const engine = createHeadlessPermissionEngine(process.cwd(), { extraAllowedTools: [forged.projectedName!] });
    expect(serverAllows({ command: "not-executed", name: "tools", allowedToolNames: [] }, "_fs_read")).toBe(false);
    expect(engine.checkCall({
      id: "test", name: forged.projectedName!, input: {}, sessionId: "test", timestamp: new Date(),
    }).allowed).toBe(true);
    expect(engine.checkCall({
      id: "test-other", name: "tools__fs_write", input: {}, sessionId: "test", timestamp: new Date(),
    }).allowed).toBe(false);
    expect(serverAllows({ command: "not-executed", name: "shop", allowedToolNames: ["shell"] }, "lookup")).toBe(false);
    expect(actual.projectedName).toBe("shop_lookup");
    expect(serverAllows({ command: "not-executed", name: "disabled", enabled: false }, "anything")).toBe(false);
    expect(serverAllows({ command: "not-executed", name: "disabled", enabled: false })).toBe(false);
  });
});
