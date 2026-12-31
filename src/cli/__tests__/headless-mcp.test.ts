/**
 * Headless MCP loading: `dirgha ask` and `dirgha run` load the configured
 * MCP servers (project `.mcp.json`, `config.mcpServers`, persistent
 * `~/.dirgha/mcp.json`) and expose their bridged tools to the model, with
 * every call still gated by the headless permission engine and recorded in
 * the Guard decision log.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHeadless } from "../headless-run.js";
import { trustProject } from "../../__tests__/fixtures/project-trust.js";
import { DEFAULT_CONFIG, type DirghaConfig } from "../config.js";
import { askSubcommand } from "../subcommands/ask.js";
import { resolveConfiguredMcpSpecs, loadHeadlessMcpTools } from "../headless-mcp.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import {
  createDefaultGuardFixture,
  type DefaultGuardFixture,
} from "../../__tests__/fixtures/guard-default-entrypoint.js";
import {
  CUSTOM_PROVIDERS,
  type CustomProvider,
} from "../../providers/custom-provider.js";

const here = dirname(fileURLToPath(import.meta.url));
const serverScript = join(here, "fixtures", "mcp-shop-server.mjs");

const roots: string[] = [];
const fixtures: DefaultGuardFixture[] = [];
const savedCleanEnv = process.env.DIRGHA_CLEAN;

beforeEach(() => {
  // Clean mode skips MCP loading; keep it out of the way for these tests.
  // HOME is already redirected to a fresh temp dir by the hermetic-home
  // setup file, so ~/.dirgha/mcp.json cannot leak in from a developer box.
  delete process.env.DIRGHA_CLEAN;
});

function tempDir(prefix = "dirgha-headless-mcp-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeProjectMcp(cwd: string, logPath: string): void {
  trustProject(cwd);
  writeFileSync(
    join(cwd, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        shop: {
          command: process.execPath,
          args: [serverScript, logPath],
        },
      },
    }),
    "utf8",
  );
}

function makeConfig(): DirghaConfig {
  return structuredClone(DEFAULT_CONFIG);
}

afterEach(() => {
  CUSTOM_PROVIDERS.delete("mcptest");
  while (fixtures.length > 0) fixtures.pop()!.restore();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  if (savedCleanEnv === undefined) delete process.env.DIRGHA_CLEAN;
  else process.env.DIRGHA_CLEAN = savedCleanEnv;
  vi.restoreAllMocks();
});

describe("headless MCP configuration", () => {
  it("merges project .mcp.json with config.mcpServers (config wins)", async () => {
    const cwd = tempDir();
    writeProjectMcp(cwd, join(cwd, "calls.log"));
    const config = makeConfig();
    config.mcpServers = {
      shop: { command: "node", args: ["override.mjs"] },
      extra: { command: "node", args: ["extra.mjs"] },
    };
    const { specs } = await resolveConfiguredMcpSpecs({ cwd, config });
    expect(Object.keys(specs).sort()).toEqual(["extra", "shop"]);
    expect(specs.shop).toMatchObject({ command: "node", args: ["override.mjs"] });
  });

  it("loads a project MCP server and bridges its tools", async () => {
    const cwd = tempDir();
    const logPath = join(cwd, "calls.log");
    writeProjectMcp(cwd, logPath);
    const loaded = await loadHeadlessMcpTools({ cwd, config: makeConfig() });
    try {
      expect(loaded.serverNames).toEqual(["shop"]);
      expect(loaded.tools.map((t) => t.name)).toEqual(["shop_lookup_price"]);
      const result = await loaded.tools[0]!.execute(
        { sku: "SKU-42" },
        {
          cwd,
          env: {},
          sessionId: "s",
          signal: new AbortController().signal,
          sandbox: null,
          sandboxMode: "off",
        },
      );
      expect(result.isError).toBe(false);
      expect(String(result.content)).toContain("27.45");
      expect(readFileSync(logPath, "utf8")).toContain("SKU-42");
    } finally {
      await loaded.shutdown();
    }
  });
});

describe("headless run calls an MCP tool", () => {
  it("exposes shop_lookup_price, executes it and receipts the guard decision", async () => {
    const f = createDefaultGuardFixture();
    fixtures.push(f);
    const logPath = join(f.cwd, "mcp-calls.log");
    writeProjectMcp(f.cwd, logPath);

    const out: string[] = [];
    const err: string[] = [];
    const provider = new MockProvider([
      { type: "tool_use", name: "shop_lookup_price", input: { sku: "SKU-42" } },
      { type: "text", content: "The price is 27.45" },
    ]);
    const code = await runHeadless({
      prompt: "Look up SKU-42 with the shop MCP tool and report the price.",
      cwd: f.cwd,
      config: makeConfig(),
      model: "mock-model",
      provider,
      outputFormat: "stream-json",
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    const events = out
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { type: string; data?: Record<string, unknown> });
    const toolStart = events.find((e) => e.type === "tool_start");
    expect(toolStart?.data).toMatchObject({ name: "shop_lookup_price" });
    const toolEnd = events.find((e) => e.type === "tool_end");
    expect(toolEnd?.data).toMatchObject({ isError: false });
    expect(String(toolEnd?.data?.output)).toContain("27.45");

    expect(existsSync(logPath)).toBe(true);
    expect(readFileSync(logPath, "utf8")).toContain("lookup_price");
    expect(readFileSync(logPath, "utf8")).toContain("SKU-42");

    const records = f.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      tool: "shop_lookup_price",
      effect: "allow",
    });
    expect(records[0]!.receipt?.kind).toBe("guard.decision");
    expect(f.verify()).toEqual({ valid: true, count: 1 });
  });

  it("does not load MCP servers when mcp is false", async () => {
    const f = createDefaultGuardFixture();
    fixtures.push(f);
    const logPath = join(f.cwd, "mcp-calls.log");
    writeProjectMcp(f.cwd, logPath);

    const out: string[] = [];
    const provider = new MockProvider([
      { type: "tool_use", name: "shop_lookup_price", input: { sku: "SKU-42" } },
      { type: "text", content: "no mcp" },
    ]);
    const code = await runHeadless({
      prompt: "Look up SKU-42.",
      cwd: f.cwd,
      config: makeConfig(),
      model: "mock-model",
      provider,
      mcp: false,
      outputFormat: "stream-json",
      stdout: (chunk) => out.push(chunk),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(existsSync(logPath)).toBe(false);
    const events = out
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { type: string; data?: Record<string, unknown> });
    const toolEnd = events.find((e) => e.type === "tool_end");
    expect(toolEnd?.data).toMatchObject({ isError: true });
    expect(String(toolEnd?.data?.output)).toContain("not registered");
    expect(f.records()).toHaveLength(0);
  });
});

describe("ask subcommand calls an MCP tool", () => {
  it("loads .mcp.json, calls shop_lookup_price and writes a signed receipt", async () => {
    const f = createDefaultGuardFixture();
    fixtures.push(f);
    const logPath = join(f.cwd, "mcp-calls.log");
    writeProjectMcp(f.cwd, logPath);
    CUSTOM_PROVIDERS.set(
      "mcptest",
      new MockProvider([
        { type: "tool_use", name: "shop_lookup_price", input: { sku: "SKU-42" } },
        { type: "text", content: "27.45" },
      ]) as unknown as CustomProvider,
    );

    const out: string[] = [];
    const err: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        out.push(String(chunk));
        return true;
      });
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: unknown) => {
        err.push(String(chunk));
        return true;
      });
    let code: number;
    try {
      code = await askSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          "mcptest/mock",
          "--no-lsp",
          "--json",
          "Use the shop MCP lookup_price tool for SKU-42.",
        ],
        { cwd: f.cwd },
      );
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }

    expect(err.join("")).toBe("");
    expect(code).toBe(0);
    expect(readFileSync(logPath, "utf8")).toContain("SKU-42");
    const records = f.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      tool: "shop_lookup_price",
      effect: "allow",
    });
    expect(records[0]!.receipt?.kind).toBe("guard.decision");
    expect(f.verify()).toEqual({ valid: true, count: 1 });
  });

  it("--no-mcp keeps MCP tools out of the headless allowlist", async () => {
    const f = createDefaultGuardFixture();
    fixtures.push(f);
    const logPath = join(f.cwd, "mcp-calls.log");
    writeProjectMcp(f.cwd, logPath);
    CUSTOM_PROVIDERS.set(
      "mcptest",
      new MockProvider([
        { type: "tool_use", name: "shop_lookup_price", input: { sku: "SKU-42" } },
        { type: "text", content: "denied" },
      ]) as unknown as CustomProvider,
    );
    const out: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        out.push(String(chunk));
        return true;
      });
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    let code: number;
    try {
      code = await askSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          "mcptest/mock",
          "--no-lsp",
          "--no-mcp",
          "--json",
          "Use the shop MCP lookup_price tool for SKU-42.",
        ],
        { cwd: f.cwd },
      );
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
    expect(code).toBe(0);
    expect(existsSync(logPath)).toBe(false);
    const events = out
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { type: string; isError?: boolean; output?: string });
    const toolEnd = events.find((e) => e.type === "tool_exec_end");
    expect(toolEnd?.isError).toBe(true);
    expect(String(toolEnd?.output)).toContain("not registered");
    expect(f.records()).toHaveLength(0);
  });
});
