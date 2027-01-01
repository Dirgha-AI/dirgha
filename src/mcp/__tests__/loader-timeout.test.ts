/**
 * Offline tests for per-server MCP timeout plumbing:
 * loader -> DefaultMcpClient / HttpTransport, and mcp-config persistence.
 *
 * Transport and client are mocked so nothing is spawned.
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustProject } from "../../__tests__/fixtures/project-trust.js";

const hoisted = vi.hoisted(() => ({
  clientOpts: [] as Array<{ requestTimeoutMs?: number }>,
  stdioOpts: [] as Array<Record<string, unknown>>,
  httpOpts: [] as Array<Record<string, unknown>>,
}));

vi.mock("../client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client.js")>();
  class FakeMcpClient {
    constructor(_transport: unknown, opts: { requestTimeoutMs?: number } = {}) {
      hoisted.clientOpts.push(opts);
    }
    async initialize() {
      return {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "fake", version: "0" },
        capabilities: {},
      };
    }
    async listTools() {
      return [];
    }
    async callTool() {
      return { content: [] };
    }
    async close() {}
  }
  return { ...actual, DefaultMcpClient: FakeMcpClient };
});

vi.mock("../transport.js", () => {
  class FakeTransport {
    constructor(private bucket: Array<Record<string, unknown>>, opts: Record<string, unknown>) {
      bucket.push(opts);
    }
    async send() {}
    onMessage() {}
    onClose() {}
    async close() {}
  }
  return {
    StdioTransport: class extends FakeTransport {
      constructor(opts: Record<string, unknown>) {
        super(hoisted.stdioOpts, opts);
      }
    },
    HttpTransport: class extends FakeTransport {
      constructor(opts: Record<string, unknown>) {
        super(hoisted.httpOpts, opts);
      }
    },
  };
});

vi.mock("../tool-bridge.js", () => ({
  bridgeMcpTools: async () => [],
}));

import { loadMcpServers } from "../loader.js";
import {
  loadMcpConfig,
  loadProjectMcpServers,
  saveMcpConfig,
} from "../mcp-config.js";

beforeEach(() => {
  hoisted.clientOpts.length = 0;
  hoisted.stdioOpts.length = 0;
  hoisted.httpOpts.length = 0;
});

describe("loadMcpServers timeout plumbing", () => {
  it("passes a stdio server's timeoutMs (120000) to DefaultMcpClient", async () => {
    await loadMcpServers({
      savvy: { command: "savvy", args: ["mcp"], timeoutMs: 120_000 },
    });
    expect(hoisted.stdioOpts).toHaveLength(1);
    expect(hoisted.stdioOpts[0]).toMatchObject({ command: "savvy", args: ["mcp"] });
    expect(hoisted.clientOpts).toEqual([{ requestTimeoutMs: 120_000 }]);
  });

  it("keeps the 30 s default when a stdio server sets no timeoutMs", async () => {
    await loadMcpServers({ plain: { command: "node", args: ["server.js"] } });
    expect(hoisted.clientOpts).toEqual([{ requestTimeoutMs: 30_000 }]);
  });

  it("forwards an http server's timeoutMs to both transport and client", async () => {
    await loadMcpServers({
      remote: { url: "https://mcp.example.com/v1", timeoutMs: 120_000 },
    });
    expect(hoisted.httpOpts[0]).toMatchObject({
      url: "https://mcp.example.com/v1",
      timeoutMs: 120_000,
    });
    expect(hoisted.clientOpts).toEqual([{ requestTimeoutMs: 120_000 }]);
  });

  it("isolates per-server timeouts in one load", async () => {
    await loadMcpServers({
      savvy: { command: "savvy", args: ["mcp"], timeoutMs: 120_000 },
      other: { command: "other" },
    });
    expect(hoisted.clientOpts).toEqual([
      { requestTimeoutMs: 120_000 },
      { requestTimeoutMs: 30_000 },
    ]);
  });
});

describe("mcp-config timeoutMs preservation", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-mcp-timeout-"));
    trustProject(dir);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("normalizeServerEntry preserves valid timeoutMs on stdio and http entries", async () => {
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          savvy: { command: "savvy", args: ["mcp"], timeoutMs: 120_000 },
          remote: { url: "https://mcp.example.com/v1", timeoutMs: 45_000 },
          zero: { command: "x", timeoutMs: 0 },
          negative: { command: "x", timeoutMs: -1 },
          stringly: { command: "x", timeoutMs: "120000" },
          plain: { command: "x" },
        },
      }),
      "utf8",
    );
    const servers = await loadProjectMcpServers(dir);
    expect(servers.savvy).toEqual({
      type: "stdio",
      command: "savvy",
      args: ["mcp"],
      timeoutMs: 120_000,
    });
    expect(servers.remote).toEqual({
      type: "http",
      url: "https://mcp.example.com/v1",
      timeoutMs: 45_000,
    });
    expect(servers.zero.timeoutMs).toBeUndefined();
    expect(servers.negative.timeoutMs).toBeUndefined();
    expect(servers.stringly.timeoutMs).toBeUndefined();
    expect(servers.plain.timeoutMs).toBeUndefined();
  });

  it("saveMcpConfig/loadMcpConfig round-trips timeoutMs in ~/.dirgha/mcp.json", async () => {
    await saveMcpConfig({
      savvy: {
        type: "stdio",
        command: "savvy",
        args: ["mcp"],
        timeoutMs: 120_000,
      },
    });
    const loaded = await loadMcpConfig();
    expect(loaded.savvy).toMatchObject({
      type: "stdio",
      command: "savvy",
      args: ["mcp"],
      timeoutMs: 120_000,
    });
  });
});
