/**
 * M-09: split MCP timeouts — 30 s startup, 30 s catalog, 12 h execution, with
 * a per-server `timeout` override; a legacy `timeoutMs` still applies to all.
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_MCP_TIMEOUTS,
  DefaultMcpClient,
  requestKindForMethod,
  resolveMcpTimeouts,
  type McpTimeouts,
} from "../client.js";
import type { Transport } from "../transport.js";
import { normalizeMcpServerEntry } from "../mcp-config.js";

class IdleTransport implements Transport {
  onMessage(): void {}
  onClose(): void {}
  async send(): Promise<void> {}
  async close(): Promise<void> {}
}

describe("MCP split timeouts (M-09)", () => {
  it("defaults to 30 s startup, 30 s catalog and 12 h execution", () => {
    expect(DEFAULT_MCP_TIMEOUTS).toEqual({
      startupMs: 30_000,
      catalogMs: 30_000,
      executionMs: 43_200_000,
    });
    expect(resolveMcpTimeouts()).toEqual(DEFAULT_MCP_TIMEOUTS);
    expect(resolveMcpTimeouts({})).toEqual(DEFAULT_MCP_TIMEOUTS);
  });

  it("keeps the legacy single timeoutMs applying to every phase", () => {
    expect(resolveMcpTimeouts({ timeoutMs: 120_000 })).toEqual({
      startupMs: 120_000,
      catalogMs: 120_000,
      executionMs: 120_000,
    });
  });

  it("applies per-phase overrides on top of the defaults", () => {
    const t = resolveMcpTimeouts({ timeout: { startupMs: 5_000, executionMs: 600_000 } });
    expect(t).toEqual({ startupMs: 5_000, catalogMs: 30_000, executionMs: 600_000 });
  });

  it("classifies request methods into startup, catalog and execution", () => {
    expect(requestKindForMethod("initialize")).toBe("startup");
    expect(requestKindForMethod("tools/list")).toBe("catalog");
    expect(requestKindForMethod("resources/list")).toBe("catalog");
    expect(requestKindForMethod("prompts/list")).toBe("catalog");
    expect(requestKindForMethod("tools/call")).toBe("execution");
    expect(requestKindForMethod("resources/read")).toBe("execution");
  });

  it("the client picks the timeout by request kind", () => {
    const timeouts: Partial<McpTimeouts> = { startupMs: 1_000, catalogMs: 2_000, executionMs: 3_000 };
    const client = new DefaultMcpClient(new IdleTransport(), { timeouts });
    expect(client.timeoutFor("initialize")).toBe(1_000);
    expect(client.timeoutFor("tools/list")).toBe(2_000);
    expect(client.timeoutFor("tools/call")).toBe(3_000);
    const legacy = new DefaultMcpClient(new IdleTransport(), { requestTimeoutMs: 7_000 });
    expect(legacy.timeoutFor("tools/call")).toBe(7_000);
  });

  it("normalizes a per-server timeout block from mcp.json", () => {
    const entry = normalizeMcpServerEntry({
      url: "https://mcp.example.com/v1",
      timeout: { startupMs: 1000, catalogMs: 2000, executionMs: 3000, bogus: 5 },
    });
    expect(entry?.timeout).toEqual({ startupMs: 1000, catalogMs: 2000, executionMs: 3000 });
    expect(entry?.timeoutMs).toBeUndefined();
  });
});
