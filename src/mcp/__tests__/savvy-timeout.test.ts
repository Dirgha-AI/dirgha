/**
 * P0-2: the MCP request timeout is per-server configurable, and every other
 * server keeps the 30 s default. A computer-use turn needs longer than 30 s;
 * a crashed server must still not hang the parent forever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Transport } from "../transport.js";
import { DefaultMcpClient } from "../client.js";
import { loadMcpServers } from "../loader.js";

// The loader would otherwise spawn real child processes for stdio servers.
vi.mock("../transport.js", () => {
  class StubTransport {
    onMessage(_handler: (message: unknown) => void): void {}
    onClose(_handler: () => void): void {}
    async send(_message: unknown): Promise<void> {}
    async close(): Promise<void> {}
  }
  return {
    StdioTransport: StubTransport,
    HttpTransport: StubTransport,
    Transport: class {},
  };
});

function stubTransport(): Transport {
  return {
    send: async () => {},
    onMessage: () => {},
    onClose: () => {},
    close: async () => {},
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("DefaultMcpClient request timeout", () => {
  it("keeps the 30 s default", async () => {
    const client = new DefaultMcpClient(stubTransport());
    const request = client.callTool("slow", {});
    let settled = false;
    request.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    const rejection = expect(request).rejects.toThrow(
      "MCP request timed out after 30000ms",
    );

    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(settled).toBe(true);
  });

  it("honours a 120 s override: pending at 30 s, rejects at 120 s", async () => {
    const client = new DefaultMcpClient(stubTransport(), {
      requestTimeoutMs: 120_000,
    });
    const request = client.callTool("savvy_act", {});
    let settled = false;
    request.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    const rejection = expect(request).rejects.toThrow(
      "MCP request timed out after 120000ms",
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(90_000);
    await rejection;
    expect(settled).toBe(true);
  });
});

describe("loadMcpServers timeout plumbing", () => {
  it("passes a stdio server's timeoutMs to its client", async () => {
    const onWarn = vi.fn();
    const loading = loadMcpServers(
      { savvy: { command: "node", args: ["mcp"], timeoutMs: 120_000 } },
      { onWarn },
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(onWarn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(90_000);
    await loading;
    expect(onWarn).toHaveBeenCalledTimes(1);
    expect(onWarn.mock.calls[0]?.[0]).toContain(
      "MCP request timed out after 120000ms",
    );
  });

  it("keeps the 30 s default when no timeoutMs is declared", async () => {
    const onWarn = vi.fn();
    const loading = loadMcpServers({ other: { command: "node" } }, { onWarn });

    await vi.advanceTimersByTimeAsync(30_000);
    await loading;
    expect(onWarn).toHaveBeenCalledTimes(1);
    expect(onWarn.mock.calls[0]?.[0]).toContain(
      "MCP request timed out after 30000ms",
    );
  });
});
