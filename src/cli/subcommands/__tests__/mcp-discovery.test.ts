/* Licensed under the Apache License, Version 2.0. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpSubcommand } from "../mcp.js";
import { trustProject } from "../../../__tests__/fixtures/project-trust.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "../../__tests__/fixtures/mcp-shop-server.mjs");
const directories: string[] = [];

function config(mode: "discovery" | "tools-only" | "initialize-error" | "large-resource" | "stalled" | "stalled-list" = "discovery"): { path: string; cwd: string; log: string } {
  const cwd = mkdtempSync(join(tmpdir(), "dirgha-mcp-discovery-"));
  directories.push(cwd);
  const log = join(cwd, "events.log");
  const env: Record<string, string> = { MCP_DISCOVERY_FIXTURE: "1" };
  if (mode === "tools-only") env.MCP_TOOLS_ONLY_FIXTURE = "1";
  if (mode === "large-resource") env.MCP_LARGE_RESOURCE_FIXTURE = "1";
  if (mode === "stalled") env.MCP_STALLED_FIXTURE = "1";
  if (mode === "stalled-list") env.MCP_LIST_STALLED_FIXTURE = "1";
  if (mode === "initialize-error") env.MCP_INIT_ERROR_FIXTURE = "1";
  const path = join(cwd, "config.json");
  writeFileSync(path, JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [fixture, log], env, timeoutMs: 2_000,
  } } }), "utf8");
  return { path, cwd, log };
}

async function run(args: string[], cwd: string): Promise<{
  code: number; json: any; stdout: string; stderr: string;
}> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk)); return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk)); return true;
  });
  try {
    const code = await mcpSubcommand.run(args, { cwd });
    const stdout = out.join("");
    return { code, json: JSON.parse(stdout), stdout, stderr: err.join("") };
  } finally {
    vi.restoreAllMocks();
  }
}

const strict = (cwd: string, path: string, args: string[]): string[] =>
  [...args, "--mcp-config", path, "--strict-mcp-config", "--json"];

afterEach(() => {
  vi.restoreAllMocks();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe("mcp discovery CLI", () => {
  it("strictly enumerates explicit config without spawning or loading ambient servers", async () => {
    const { path, cwd } = config();
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: {
      ambient: { command: process.execPath, args: [fixture] },
    } }), "utf8");
    const result = await run(strict(cwd, path, ["list"]), cwd);
    expect(result.code).toBe(0);
    expect(result.json).toEqual({ ok: true, data: { servers: [
      { name: "fixture", configured: true, source: "--mcp-config" },
    ] } });
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toBe("");
  });

  it("overlays explicit config on ambient servers, with explicit entries taking precedence", async () => {
    const { path, cwd } = config();
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: {
      ambient: { command: process.execPath, args: [fixture, join(cwd, "ambient.log")] },
      fixture: { command: join(cwd, "ambient-command-must-not-win") },
    } }), "utf8");
    trustProject(cwd);
    const listed = await run(["list", "--mcp-config", path, "--json"], cwd);
    expect(listed).toMatchObject({ code: 0, json: { ok: true, data: { servers: [
      { name: "ambient", configured: true, source: "project" },
      { name: "fixture", configured: true, source: "--mcp-config" },
    ] } } });
    const tools = await run(["list", "fixture", "tools", "--mcp-config", path, "--json"], cwd);
    expect(tools.json.data.tools).toEqual([expect.objectContaining({ name: "lookup_price" })]);
    expect(tools.json.data.source).toBe("--mcp-config");
  });

  it("rejects missing, mixed and opposite empty explicit transport fields", async () => {
    const { path, cwd, log } = config();
    for (const spec of [
      { command: process.execPath, url: "" },
      { command: "", url: "https://example.invalid/mcp" },
      { command: process.execPath, url: "https://example.invalid/mcp" },
      {},
    ]) {
      writeFileSync(path, JSON.stringify({ mcpServers: { fixture: spec } }), "utf8");
      const result = await run(strict(cwd, path, ["list", "fixture"]), cwd);
      expect(result).toMatchObject({ code: 1, json: { ok: false, error: { code: "INTERNAL" } } });
      expect(result.json.error.message).toContain("exactly one non-empty command or url");
    }
    expect(() => readFileSync(log, "utf8")).toThrow();
  });

  it("discovers real tools, resources, prompts and templates and closes the server", async () => {
    const { path, cwd, log } = config();
    const result = await run(strict(cwd, path, ["list", "fixture"]), cwd);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("fixture diagnostics stay on stderr");
    expect(result.json).toMatchObject({ ok: true, data: {
      server: "fixture", configured: true,
      serverInfo: { name: "shop", version: "1.0.0" },
      tools: [{ name: "lookup_price" }],
      resources: [{ uri: "fixture://readme" }],
      prompts: [{ name: "fixture-briefing" }],
      resourceTemplates: [{ uriTemplate: "fixture://items/{id}" }],
      failures: [],
    } });
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain('"event":"shutdown"'));
    const events = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events.map((event) => event.method)).toEqual(expect.arrayContaining([
      "tools/list", "resources/list", "resources/templates/list", "prompts/list",
    ]));
    const requests = events.filter((event) => event.event === "request");
    expect(requests[0]).toMatchObject({ method: "initialize" });
    const initialized = events.findIndex((event) => event.event === "initialized");
    expect(initialized).toBeGreaterThan(0);
    expect(requests.slice(0, 2).map((event) => event.method)).toEqual([
      "initialize", "notifications/initialized",
    ]);
  });

  it("filters one kind and returns the real resource contents", async () => {
    const { path, cwd, log } = config();
    const listed = await run(strict(cwd, path, ["list", "fixture", "prompts"]), cwd);
    expect(listed.json.data.prompts[0]).toMatchObject({ name: "fixture-briefing" });
    expect(listed.json.data.tools).toBeUndefined();
    expect(listed.json.data.resourceTemplates).toBeUndefined();
    const read = await run(strict(cwd, path, ["read", "fixture", "fixture://readme"]), cwd);
    expect(read).toMatchObject({ code: 0, json: { ok: true, data: {
      server: "fixture", uri: "fixture://readme",
      contents: [{ uri: "fixture://readme", mimeType: "text/plain", text: "real local MCP fixture contents" }],
    } } });
    await vi.waitFor(() => expect(readFileSync(log, "utf8").match(/"event":"shutdown"/g)).toHaveLength(2));
  });

  it("returns one stable NOT_FOUND envelope and never spawns an unknown server", async () => {
    const { path, cwd, log } = config();
    const result = await run(strict(cwd, path, ["list", "missing", "--json"]), cwd);
    expect(result).toMatchObject({ code: 1, json: {
      ok: false, error: { code: "NOT_FOUND", message: "MCP server not found: missing" },
    } });
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toBe("");
    expect(() => readFileSync(log, "utf8")).toThrow();
  });

  it("surfaces refused methods as failure data and closes on every error", async () => {
    const { path, cwd, log } = config("tools-only");
    const list = await run(strict(cwd, path, ["list", "fixture"]), cwd);
    expect(list.code, readFileSync(log, "utf8") + JSON.stringify(list.json)).toBe(1);
    expect(list.json).toMatchObject({ ok: false, error: { code: "INTERNAL" }, data: {
      tools: [],
    } });
    expect(list.json.data.failures.map((failure: { kind: string }) => failure.kind)).toEqual([
      "resources", "prompts", "templates",
    ]);
    expect(list.stdout.trim().split("\n")).toHaveLength(1);
    const refused = await run(strict(cwd, path, ["read", "fixture", "fixture://refused"]), cwd);
    expect(refused).toMatchObject({ code: 1, json: {
      ok: false, error: { code: "INTERNAL", message: "MCP server does not advertise resources discovery" },
    } });
    expect(refused.stdout.trim().split("\n")).toHaveLength(1);
    const events = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method?: string });
    expect(events.some((event) => event.method === "resources/read")).toBe(false);
    await vi.waitFor(() => expect(readFileSync(log, "utf8").match(/"event":"shutdown"/g)).toHaveLength(2));
  });

  it("closes a real transport after initialization is refused", async () => {
    const { path, cwd, log } = config("initialize-error");
    const result = await run(strict(cwd, path, ["read", "fixture", "fixture://readme"]), cwd);
    expect(result).toMatchObject({ code: 1, json: {
      ok: false, error: { code: "INTERNAL", message: "-32001: initialization refused" },
    } });
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain('"event":"shutdown"'));
  });

  it("refuses an oversized resource and never prints its unbounded contents", async () => {
    const { path, cwd, log } = config("large-resource");
    const result = await run(strict(cwd, path, ["read", "fixture", "fixture://readme"]), cwd);
    expect(result.code, JSON.stringify({ result: result.json, diagnostics: result.stderr })).toBe(1);
    expect(result.json).toMatchObject({ ok: false, error: { code: "INTERNAL", hint: "discovery-output-limit" } });
    expect(result.stdout.length).toBeLessThan(1024);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(result.stdout).not.toContain("must-not-leak-through-discovery");
    expect(result.stdout).not.toContain("x".repeat(1024));
    expect(result.stderr).not.toContain("must-not-leak-through-discovery");
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain('"event":"shutdown"'));
  });

  it("honors a bounded per-request timeout and shuts down the child", async () => {
    const { path, cwd, log } = config("stalled");
    const result = await run(strict(cwd, path, ["read", "fixture", "fixture://readme", "--timeout-ms", "75"]), cwd);
    expect(result).toMatchObject({ code: 1, json: { ok: false, error: { code: "INTERNAL", hint: "timeout" } } });
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain('"event":"shutdown"'));
  });

  it("classifies an unavailable discovery list timeout as an error, not partial", async () => {
    const { path, cwd, log } = config("stalled-list");
    const result = await run(strict(cwd, path, ["list", "fixture", "tools", "--timeout-ms", "75"]), cwd);
    expect(result).toMatchObject({ code: 1, json: {
      ok: false,
      data: { status: "error", failures: [{ kind: "tools", code: "timeout" }] },
    } });
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain('"event":"shutdown"'));
  });

  it("refuses invalid or duplicate timeout flags before spawning a server", async () => {
    const { path, cwd } = config();
    for (const args of [["--timeout-ms", "0"], ["--timeout-ms", "2147483648"], ["--timeout-ms", "25", "--timeout-ms", "25"]]) {
      const result = await run(strict(cwd, path, ["list", "fixture", ...args]), cwd);
      expect(result).toMatchObject({ code: 1, json: { ok: false, error: { code: "INTERNAL" } } });
      expect(result.json.error.message).toContain("--timeout-ms requires");
      expect(result.stdout.trim().split("\n")).toHaveLength(1);
    }
  });

  it("supports explicit prompts/get through the real bounded client", async () => {
    const { path, cwd } = config();
    writeFileSync(path, JSON.stringify({ mcpServers: { fixture: {
      command: process.execPath, args: [fixture], env: { MCP_DISCOVERY_FIXTURE: "1" },
    } } }), "utf8");
    const { createMcpClient } = await import("../../../mcp/client.js");
    const client = createMcpClient({
      command: process.execPath,
      args: [fixture, join(cwd, "events.log")],
      env: { MCP_DISCOVERY_FIXTURE: "1" },
      timeoutMs: 2_000,
    }, { discovery: true });
    try {
      await client.initialize();
      await expect(client.getPrompt("fixture-briefing", { topic: "roots" })).resolves.toMatchObject({
        messages: [{ role: "user", content: { type: "text", text: "Brief me on roots" } }],
      });
    } finally {
      await client.close();
    }
  });

  it("turns an oversized configured-server inventory into one failed JSON result", async () => {
    const { path, cwd, log } = config();
    const servers: Record<string, unknown> = {};
    for (let index = 0; index < 800; index += 1) {
      servers[`server-${index}-${"long-configured-name".repeat(8)}`] = { url: "http://127.0.0.1:1" };
    }
    writeFileSync(path, JSON.stringify({ mcpServers: servers }), "utf8");
    const result = await run(strict(cwd, path, ["list"]), cwd);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ ok: false, error: { code: "DISCOVERY_OUTPUT_LIMIT" } });
    expect(result.stdout.length).toBeLessThan(1024);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(() => readFileSync(log, "utf8")).toThrow();
  });

  it("requires an explicit file in strict mode and rejects unknown flags as JSON", async () => {
    const { cwd, log } = config();
    const missing = await run(["list", "--strict-mcp-config"], cwd);
    expect(missing).toMatchObject({ code: 1, json: { ok: false } });
    expect(missing.json.error.message).toContain("requires --mcp-config");
    const unknown = await run(["list", "--not-an-mcp-flag"], cwd);
    expect(unknown).toMatchObject({ code: 1, json: { ok: false } });
    expect(unknown.json.error.message).toContain("Unknown MCP discovery flag");
    expect(() => readFileSync(log, "utf8")).toThrow();
  });

  it("emits a typed discovery program with concrete projections and explicit client capabilities", async () => {
    const { path, cwd, log } = config();
    const result = await run(strict(cwd, path, ["--discover"]), cwd);
    expect(result).toMatchObject({ code: 0, json: { ok: true, data: {
      mode: "discovery", plugins: [],
      servers: [{ name: "fixture", configured: true, source: "--mcp-config", status: "enabled" }], failures: [],
      inspections: [{ server: "fixture", protocolVersion: "2026-07-28",
        serverInfo: { name: "shop", version: "1.0.0" },
        serverCapabilities: { tools: {}, prompts: {}, resources: {} },
        clientCapabilities: { roots: [], capabilities: { roots: { listChanged: false }, elicitation: false } },
        tools: [{ name: "lookup_price", projected: true, projectedName: "fixture_lookup_price", projectionClass: "mcp-bridge" }],
        resources: [{ uri: "fixture://readme" }], prompts: [{ name: "fixture-briefing" }],
        resourceTemplates: [{ uriTemplate: "fixture://items/{id}" }], failures: [], status: "inspected" }],
    } } });
    expect(readFileSync(log, "utf8")).not.toContain("tools/call");
    expect(readFileSync(log, "utf8")).not.toContain("resources/read");
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain('"event":"shutdown"'));
  });

  it("wires inspect/tool/prompt aliases to the same typed summary", async () => {
    const { path, cwd } = config();
    for (const alias of ["--inspect fixture", "inspect fixture", "list-tools", "--list-tools"]) {
      const result = await run(strict(cwd, path, alias.split(" ")), cwd);
      expect(result.code, `${alias}: ${JSON.stringify(result.json)}`).toBe(0);
      expect(result.json.data.inspections[0].tools[0].projectedName).toBe("fixture_lookup_price");
    }
    for (const alias of ["list-prompts", "--list-prompts"]) {
      const result = await run(strict(cwd, path, [alias]), cwd);
      expect(result.code, `${alias}: ${JSON.stringify(result.json)}`).toBe(0);
      expect(result.json.data.inspections[0].prompts[0].name).toBe("fixture-briefing");
      expect(result.json.data.inspections[0].tools).toEqual([]);
    }
  });

  it("records unsupported capabilities, timeouts, and disabled servers without false success", async () => {
    const tools = config("tools-only");
    const refused = await run(strict(tools.cwd, tools.path, ["discover"]), tools.cwd);
    expect(refused).toMatchObject({ code: 1, json: { ok: false, data: {
      inspections: [{ status: "error", failures: expect.arrayContaining([
        expect.objectContaining({ method: "resources", code: "capability-unsupported" }),
      ]) }] } } });
    const stalled = config("stalled-list");
    const timedOut = await run(strict(stalled.cwd, stalled.path, ["discover", "tools", "--timeout-ms", "75"]), stalled.cwd);
    expect(timedOut.code).toBe(1);
    expect(timedOut.json.data.inspections[0].failures).toEqual([expect.objectContaining({ method: "tools", code: "timeout" })]);
    const disabled = config();
    writeFileSync(disabled.path, JSON.stringify({ mcpServers: { disabled: {
      enabled: false, command: join(disabled.cwd, "must-not-execute"),
    } } }), "utf8");
    const skipped = await run(strict(disabled.cwd, disabled.path, ["discover"]), disabled.cwd);
    expect(skipped).toMatchObject({ code: 0, json: { data: { servers: [{ name: "disabled", status: "disabled" }], inspections: [], failures: [] } } });
    expect(() => readFileSync(disabled.log, "utf8")).toThrow();
  });
});
