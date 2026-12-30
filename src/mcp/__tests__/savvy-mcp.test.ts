/**
 * Offline tests for the opt-in Savvy MCP injection helper.
 * Uses temp files/dirs only — never spawns Savvy or executes user input.
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  SAVVY_INSTALL_HINT,
  SAVVY_MCP_SERVER_NAME,
  SAVVY_MCP_TIMEOUT_MS,
  applySavvyMcpInjection,
  detectSavvy,
  readSavvyEnabled,
} from "../savvy-mcp.js";

async function makeExecutable(dir: string, name: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
  if (process.platform !== "win32") await chmod(path, 0o755);
  return path;
}

describe("Savvy executable detection (no execution)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-savvy-bin-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("uses SAVVY_BIN when it points at an existing file", async () => {
    const bin = await makeExecutable(dir, process.platform === "win32" ? "savvy.exe" : "savvy");
    const detected = detectSavvy({ env: { SAVVY_BIN: bin, PATH: "" }, platform: process.platform });
    expect(detected).toEqual({ installed: true, command: bin, source: "env" });
  });

  it("treats a broken SAVVY_BIN override as not installed even if PATH has savvy", async () => {
    await makeExecutable(dir, process.platform === "win32" ? "savvy.exe" : "savvy");
    const detected = detectSavvy({
      env: { SAVVY_BIN: join(dir, "missing"), PATH: dir },
      platform: process.platform,
    });
    expect(detected.installed).toBe(false);
    expect(detected.command).toBeNull();
  });

  it("scans PATH for savvy (savvy.exe on Windows) without running it", async () => {
    const binDir = join(dir, "bin");
    await mkdir(binDir, { recursive: true });
    const expected = await makeExecutable(
      binDir,
      process.platform === "win32" ? "savvy.exe" : "savvy",
    );
    const emptyDir = join(dir, "empty");
    await mkdir(emptyDir, { recursive: true });
    const detected = detectSavvy({
      env: { PATH: [emptyDir, binDir].join(delimiter) },
      platform: process.platform,
    });
    expect(detected).toEqual({ installed: true, command: expected, source: "path" });
  });

  it("returns not installed when PATH has no savvy", () => {
    const detected = detectSavvy({ env: { PATH: join(dir, "nowhere") }, platform: process.platform });
    expect(detected).toEqual({ installed: false, command: null, source: null });
  });
});

describe("readSavvyEnabled", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-savvy-config-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("defaults to false for missing, malformed or non-true values", async () => {
    const missing = join(dir, "missing.json");
    expect(readSavvyEnabled(missing)).toBe(false);

    const malformed = join(dir, "malformed.json");
    await writeFile(malformed, "{not json", "utf8");
    expect(readSavvyEnabled(malformed)).toBe(false);

    for (const [name, body] of [
      ["empty", {}],
      ["no-savvy", { model: "x" }],
      ["savvy-empty", { savvy: {} }],
      ["false", { savvy: { enabled: false } }],
      ["string", { savvy: { enabled: "true" } }],
      ["array", { savvy: [] }],
      ["null", { savvy: null }],
    ] as const) {
      const path = join(dir, `${name}.json`);
      await writeFile(path, JSON.stringify(body), "utf8");
      expect(readSavvyEnabled(path), name).toBe(false);
    }
  });

  it("is true only when savvy.enabled === true", async () => {
    const path = join(dir, "enabled.json");
    await writeFile(path, JSON.stringify({ savvy: { enabled: true } }), "utf8");
    expect(readSavvyEnabled(path)).toBe(true);
  });
});

describe("applySavvyMcpInjection", () => {
  let dir: string;
  let savvyBin: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-savvy-inject-"));
    savvyBin = await makeExecutable(
      dir,
      process.platform === "win32" ? "savvy.exe" : "savvy",
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("never injects when disabled, even if the binary exists", () => {
    const merged = { other: { command: "node" } };
    const result = applySavvyMcpInjection(merged, {
      enabled: false,
      env: { SAVVY_BIN: savvyBin },
    });
    expect(result.injected).toBe(false);
    expect(result.warning).toBeUndefined();
    expect(result.specs).toEqual({ other: { command: "node" } });
    expect(result.specs[SAVVY_MCP_SERVER_NAME]).toBeUndefined();
  });

  it("injects savvy with args ['mcp'] and timeoutMs 120000 when enabled and installed", () => {
    const merged = { other: { command: "node" } };
    const result = applySavvyMcpInjection(merged, {
      enabled: true,
      env: { SAVVY_BIN: savvyBin },
    });
    expect(result.injected).toBe(true);
    expect(result.warning).toBeUndefined();
    expect(result.specs[SAVVY_MCP_SERVER_NAME]).toEqual({
      command: savvyBin,
      args: ["mcp"],
      timeoutMs: SAVVY_MCP_TIMEOUT_MS,
    });
    expect(result.specs[SAVVY_MCP_SERVER_NAME]).toMatchObject({ timeoutMs: 120_000 });
    expect(result.specs.other).toEqual({ command: "node" });
    // Input map is not mutated.
    expect(merged).toEqual({ other: { command: "node" } });
  });

  it("does not override an explicit user savvy stdio entry", () => {
    const merged = {
      savvy: { command: "custom-savvy", args: ["serve"], timeoutMs: 5_000 },
    };
    const result = applySavvyMcpInjection(merged, {
      enabled: true,
      env: { SAVVY_BIN: savvyBin },
    });
    expect(result.injected).toBe(false);
    expect(result.warning).toBeUndefined();
    expect(result.specs.savvy).toEqual({
      command: "custom-savvy",
      args: ["serve"],
      timeoutMs: 5_000,
    });
  });

  it("does not override an explicit user savvy http entry", () => {
    const merged = { savvy: { url: "https://mcp.example.com/v1" } };
    const result = applySavvyMcpInjection(merged, {
      enabled: true,
      env: { SAVVY_BIN: savvyBin },
    });
    expect(result.injected).toBe(false);
    expect(result.specs.savvy).toEqual({ url: "https://mcp.example.com/v1" });
  });

  it("skips injection with an honest hint when enabled but the binary is missing", () => {
    const merged = { other: { command: "node" } };
    const result = applySavvyMcpInjection(merged, {
      enabled: true,
      env: { SAVVY_BIN: join(dir, "missing-savvy") },
    });
    expect(result.injected).toBe(false);
    expect(result.specs).toEqual({ other: { command: "node" } });
    expect(result.specs.savvy).toBeUndefined();
    expect(result.warning).toContain(SAVVY_INSTALL_HINT);
    expect(result.warning).toContain("SAVVY_BIN");
  });

  it("skips injection when PATH is empty and SAVVY_BIN is unset", () => {
    const result = applySavvyMcpInjection({}, {
      enabled: true,
      env: { PATH: join(dir, "empty") },
    });
    expect(result.injected).toBe(false);
    expect(result.warning).toContain("pip install dirgha-savvy");
  });
});

describe("savvy.bin recorded in config", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-savvy-config-bin-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("uses savvy.bin when it points at an executable and PATH has nothing", async () => {
    const bin = await makeExecutable(dir, process.platform === "win32" ? "savvy.exe" : "savvy");
    const configPath = join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ savvy: { bin } }), "utf8");
    const detected = detectSavvy({
      env: { PATH: join(dir, "empty") },
      platform: process.platform,
      configPath,
    });
    expect(detected).toEqual({ installed: true, command: bin, source: "config" });
  });

  it("falls through to PATH when savvy.bin is stale", async () => {
    const binDir = join(dir, "bin");
    await mkdir(binDir, { recursive: true });
    const expected = await makeExecutable(
      binDir,
      process.platform === "win32" ? "savvy.exe" : "savvy",
    );
    const configPath = join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({ savvy: { bin: join(dir, "gone", "savvy") } }),
      "utf8",
    );
    const detected = detectSavvy({
      env: { PATH: binDir },
      platform: process.platform,
      configPath,
    });
    expect(detected).toEqual({ installed: true, command: expected, source: "path" });
  });

  it("keeps SAVVY_BIN authoritative over savvy.bin", async () => {
    const recorded = await makeExecutable(dir, "recorded-savvy");
    const override = await makeExecutable(dir, "override-savvy");
    const configPath = join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ savvy: { bin: recorded } }), "utf8");
    const detected = detectSavvy({
      env: { SAVVY_BIN: override, PATH: "" },
      platform: process.platform,
      configPath,
    });
    expect(detected).toEqual({ installed: true, command: override, source: "env" });
  });
});
