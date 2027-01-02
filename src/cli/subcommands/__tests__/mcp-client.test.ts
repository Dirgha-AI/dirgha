/**
 * M-04 + M-07: `dirgha mcp add|list|logout|debug` against a temporary HOME and
 * a scripted stdio MCP server, plus `/mcp <server>:<prompt>` prompt commands.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FAKE_SERVER = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    if (msg.method === "initialize") {
      reply({ protocolVersion: "2024-11-05", serverInfo: { name: "fake-mcp", version: "0.1.0" }, capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: "Use the echo tool first." });
    } else if (msg.method === "tools/list") {
      reply({ tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
    } else if (msg.method === "resources/list") {
      reply({ resources: [{ uri: "fake://doc", name: "Doc", mimeType: "text/plain" }] });
    } else if (msg.method === "resources/read") {
      reply({ contents: [{ uri: msg.params.uri, mimeType: "text/plain", text: "resource body" }] });
    } else if (msg.method === "prompts/list") {
      reply({ prompts: [{ name: "summarize", description: "Summarize a topic", arguments: [{ name: "topic", required: true }] }] });
    } else if (msg.method === "prompts/get") {
      reply({ description: "Summarize", messages: [{ role: "user", content: { type: "text", text: "Summarize " + msg.params.arguments.topic } }] });
    } else if (msg.method === "tools/call") {
      reply({ content: [{ type: "text", text: String(msg.params.arguments?.text ?? "") }] });
    } else {
      reply({});
    }
  }
});
`;

let home: string;
let serverScript: string;
let originalHome: string | undefined;
let out: string[];
let err: string[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dirgha-mcp-home-"));
  serverScript = join(home, "fake-mcp-server.mjs");
  await writeFile(serverScript, FAKE_SERVER, "utf8");
  originalHome = process.env.HOME;
  process.env.HOME = home;
  vi.resetModules();
  out = [];
  err = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe("dirgha mcp add/list/logout/debug (M-04)", () => {
  it("parses add arguments for remote and stdio servers", async () => {
    const { parseMcpAddArgs } = await import("../mcp.js");
    expect(parseMcpAddArgs(["remote", "--url", "https://mcp.example.com/v1"])).toEqual({
      name: "remote",
      entry: { type: "http", url: "https://mcp.example.com/v1" },
    });
    expect(parseMcpAddArgs(["local", "--", "npx", "-y", "@mcp/fs", "/tmp"])).toEqual({
      name: "local",
      entry: { type: "stdio", command: "npx", args: ["-y", "@mcp/fs", "/tmp"] },
    });
    expect(parseMcpAddArgs(["bad", "--url", "file:///etc/passwd"])).toHaveProperty("error");
    expect(parseMcpAddArgs(["nothing"])).toHaveProperty("error");
  });

  it("adds a stdio server, lists it, and logs it out", async () => {
    const { mcpSubcommand } = await import("../mcp.js");
    const ctx = { cwd: home };
    expect(await mcpSubcommand.run(["add", "fake", "--", process.execPath, serverScript], ctx)).toBe(0);
    expect(out.join("")).toContain('Added MCP server "fake" [stdio]');

    out.length = 0;
    expect(await mcpSubcommand.run(["list", "--json"], ctx)).toBe(0);
    const json = JSON.parse(out.join("")) as Array<{ name: string; connected: boolean; tools: number }>;
    expect(json).toHaveLength(1);
    expect(json[0]).toMatchObject({ name: "fake", type: "stdio", connected: true, tools: 1 });

    out.length = 0;
    expect(await mcpSubcommand.run(["logout", "fake"], ctx)).toBe(0);
    expect(out.join("")).toContain('No OAuth token stored for "fake"');
  });

  it("debug prints protocol, tools, resources, prompts and instructions", async () => {
    const { mcpSubcommand } = await import("../mcp.js");
    const ctx = { cwd: home };
    expect(await mcpSubcommand.run(["add", "fake", "--", process.execPath, serverScript], ctx)).toBe(0);
    out.length = 0;
    expect(await mcpSubcommand.run(["debug", "fake"], ctx)).toBe(0);
    const text = out.join("");
    expect(text).toContain("protocol: 2024-11-05");
    expect(text).toContain("tools (1): echo");
    expect(text).toContain("resources (1): fake://doc");
    expect(text).toContain("prompts (1): summarize");
    expect(text).toContain("instructions: Use the echo tool first.");
    expect(await mcpSubcommand.run(["debug", "missing"], ctx)).toBe(1);
  });
});

describe("MCP prompts as <server>:<prompt> commands (M-07)", () => {
  it("lists prompts on connect and runs one with key=value arguments", async () => {
    const { mcpCommand } = await import("../../slash/mcp.js");
    const slashCtx = { getSession: () => undefined } as unknown as Parameters<typeof mcpCommand.execute>[1];
    const connected = await mcpCommand.execute(["connect", "stdio", "fake", process.execPath, serverScript], slashCtx);
    expect(String(connected)).toContain("Tools available: fake_echo");
    expect(String(connected)).toContain("Prompts available: fake:summarize");
    const listed = await mcpCommand.execute(["list"], slashCtx);
    expect(String(listed)).toContain("fake_echo: Echo text");
    const prompts = await mcpCommand.execute(["prompts"], slashCtx);
    expect(String(prompts)).toContain("fake:summarize");
    const ran = await mcpCommand.execute(["fake:summarize", "topic=launch"], slashCtx);
    expect(String(ran)).toBe("[user] Summarize launch");
    const unknown = await mcpCommand.execute(["fake:nope"], slashCtx);
    expect(String(unknown)).toContain('has no prompt "nope"');
    await mcpCommand.execute(["disconnect", "fake"], slashCtx);
  });

  it("parses prompt arguments and prompt command names", async () => {
    const { mcpPromptCommandName, parsePromptArgs } = await import("../../slash/mcp.js");
    expect(mcpPromptCommandName("srv", "summarize")).toBe("srv:summarize");
    expect(parsePromptArgs(["topic=launch", "tone=brief", "ignored"])).toEqual({
      topic: "launch",
      tone: "brief",
    });
  });
});
