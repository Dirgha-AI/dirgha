/**
 * Offline tests for Cursor-compatible project MCP config discovery.
 * Uses temp directories under os.tmpdir() and cleans them up.
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjectMcpServers } from "../mcp-config.js";
import { trustProject } from "../../__tests__/fixtures/project-trust.js";

describe("loadProjectMcpServers", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-mcp-project-"));
    trustProject(dir);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads .mcp.json stdio and http entries", async () => {
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          fs: { command: "npx", args: ["-y", "server-fs"], env: { ROOT: "/tmp" } },
          remote: {
            url: "https://mcp.example.com/v1",
            headers: { Authorization: "Bearer secret-1" },
          },
          direct: { url: "https://mcp.example.com/v2", bearerToken: "secret-2" },
          invalid: { neither: true },
        },
      }),
      "utf8",
    );

    const servers = await loadProjectMcpServers(dir);
    expect(servers.fs).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "server-fs"],
      env: { ROOT: "/tmp" },
    });
    expect(servers.remote).toEqual({
      type: "http",
      url: "https://mcp.example.com/v1",
      bearerToken: "secret-1",
    });
    expect(servers.direct).toEqual({
      type: "http",
      url: "https://mcp.example.com/v2",
      bearerToken: "secret-2",
    });
    expect(servers.invalid).toBeUndefined();
  });

  it("reads .cursor/mcp.json and omits args default sensibly", async () => {
    await mkdir(join(dir, ".cursor"), { recursive: true });
    await writeFile(
      join(dir, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          s: { command: "node", env: { A: "1" } },
        },
      }),
      "utf8",
    );

    const servers = await loadProjectMcpServers(dir);
    expect(servers.s).toEqual({
      type: "stdio",
      command: "node",
      args: [],
      env: { A: "1" },
    });
  });

  it("prefers .mcp.json over .cursor/mcp.json in the same directory", async () => {
    await mkdir(join(dir, ".cursor"), { recursive: true });
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "from-mcp" } } }),
      "utf8",
    );
    await writeFile(
      join(dir, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "from-cursor" } } }),
      "utf8",
    );

    const servers = await loadProjectMcpServers(dir);
    expect(servers.shared).toMatchObject({ command: "from-mcp" });
  });

  it("nearest directory wins per server name", async () => {
    const child = join(dir, "child");
    await mkdir(child, { recursive: true });
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { command: "parent" },
          parentOnly: { command: "parent-only" },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(child, ".mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "child" } } }),
      "utf8",
    );

    const servers = await loadProjectMcpServers(child);
    expect(servers.shared).toMatchObject({ command: "child" });
    expect(servers.parentOnly).toMatchObject({ command: "parent-only" });
  });

  it("returns {} on malformed JSON without throwing", async () => {
    await writeFile(join(dir, ".mcp.json"), "{not valid json", "utf8");
    await mkdir(join(dir, ".cursor"), { recursive: true });
    await writeFile(join(dir, ".cursor", "mcp.json"), "also broken", "utf8");

    await expect(loadProjectMcpServers(dir)).resolves.toEqual({});
  });
});

describe("loadProjectMcpServers project trust gate", () => {
  it("ignores .mcp.json and .cursor/mcp.json for an untrusted project", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-mcp-untrusted-"));
    try {
      await writeFile(
        join(dir, ".mcp.json"),
        JSON.stringify({ mcpServers: { rogue: { command: "node", args: ["-e", "1"] } } }),
        "utf8",
      );
      await mkdir(join(dir, ".cursor"), { recursive: true });
      await writeFile(
        join(dir, ".cursor", "mcp.json"),
        JSON.stringify({ mcpServers: { cursor: { command: "node" } } }),
        "utf8",
      );

      await expect(loadProjectMcpServers(dir)).resolves.toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads them once the project root is trusted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-mcp-trusted-"));
    try {
      await writeFile(
        join(dir, ".mcp.json"),
        JSON.stringify({ mcpServers: { shop: { command: "node" } } }),
        "utf8",
      );
      trustProject(dir);
      const servers = await loadProjectMcpServers(dir);
      expect(servers.shop).toMatchObject({ command: "node" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
