/**
 * Loop-guard and provider-timeout configuration: CLI flags, environment
 * variables and config files all reach the agent loop and the provider
 * registry, with flags winning over env and env winning over config.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { parseFlags } from "../flags.js";
import {
  mergeLoopGuardConfig,
  parseLoopGuardFlags,
  parseProviderTimeoutFlag,
} from "../headless-options.js";
import { DEFAULT_LOOP_GUARD_CONFIG, resolveLoopGuardConfig } from "../../subagents/loop-guard.js";

const roots: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-headless-options-"));
  roots.push(dir);
  return dir;
}

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("loop-guard defaults", () => {
  it("tolerates a normal test-fix-retest loop (5–8 identical failures)", () => {
    expect(DEFAULT_LOOP_GUARD_CONFIG.maxIdenticalRefusals).toBeGreaterThanOrEqual(5);
    expect(DEFAULT_LOOP_GUARD_CONFIG.maxIdenticalErrors).toBeGreaterThanOrEqual(5);
    expect(DEFAULT_LOOP_GUARD_CONFIG.maxRepeatedToolCalls).toBeGreaterThanOrEqual(5);
    expect(DEFAULT_LOOP_GUARD_CONFIG.maxIdenticalContentRepeats).toBeGreaterThanOrEqual(5);
    // True-loop protections stay in place.
    expect(DEFAULT_LOOP_GUARD_CONFIG.maxNoProgressTurns).toBe(6);
    expect(DEFAULT_LOOP_GUARD_CONFIG.maxTurnsWithoutProgress).toBe(3);
  });

  it("resolveLoopGuardConfig ignores non-positive and non-finite overrides", () => {
    const resolved = resolveLoopGuardConfig({
      maxIdenticalRefusals: 0,
      maxIdenticalErrors: -3,
      maxRepeatedToolCalls: Number.NaN,
      maxNoProgressTurns: 2,
    });
    expect(resolved.maxIdenticalRefusals).toBe(
      DEFAULT_LOOP_GUARD_CONFIG.maxIdenticalRefusals,
    );
    expect(resolved.maxIdenticalErrors).toBe(
      DEFAULT_LOOP_GUARD_CONFIG.maxIdenticalErrors,
    );
    expect(resolved.maxRepeatedToolCalls).toBe(
      DEFAULT_LOOP_GUARD_CONFIG.maxRepeatedToolCalls,
    );
    expect(resolved.maxNoProgressTurns).toBe(2);
  });
});

describe("loop-guard and timeout CLI flags", () => {
  it("parses loop-guard flags as positive integers", () => {
    const { flags } = parseFlags([
      "--max-identical-refusals",
      "9",
      "--max-identical-errors=7",
      "--max-repeated-tool-calls",
      "12",
      "--max-identical-content-repeats",
      "4",
      "--max-turns-without-progress",
      "5",
      "--max-no-progress-turns",
      "6",
      "--provider-timeout-ms",
      "240000",
      "prompt",
    ]);
    expect(flags["max-identical-refusals"]).toBe("9");
    expect(flags["max-identical-errors"]).toBe("7");
    expect(flags["max-repeated-tool-calls"]).toBe("12");
    expect(flags["max-identical-content-repeats"]).toBe("4");
    expect(flags["max-turns-without-progress"]).toBe("5");
    expect(flags["max-no-progress-turns"]).toBe("6");
    expect(flags["provider-timeout-ms"]).toBe("240000");
    const parsed = parseLoopGuardFlags(flags);
    expect(parsed.errors).toEqual([]);
    expect(parsed.loopGuard).toEqual({
      maxIdenticalRefusals: 9,
      maxIdenticalErrors: 7,
      maxRepeatedToolCalls: 12,
      maxIdenticalContentRepeats: 4,
      maxTurnsWithoutProgress: 5,
      maxNoProgressTurns: 6,
    });
    expect(parseProviderTimeoutFlag(flags)).toEqual({ timeoutMs: 240000 });
  });

  it("rejects non-positive or non-numeric values", () => {
    const zero = parseLoopGuardFlags({ "max-identical-refusals": "0" });
    expect(zero.loopGuard).toEqual({});
    expect(zero.errors).toEqual(["--max-identical-refusals must be a positive integer"]);
    const text = parseLoopGuardFlags({ "max-identical-errors": "many" });
    expect(text.errors).toEqual(["--max-identical-errors must be a positive integer"]);
    const bool = parseLoopGuardFlags({ "max-repeated-tool-calls": true });
    expect(bool.errors).toEqual(["--max-repeated-tool-calls must be a positive integer"]);
    expect(parseProviderTimeoutFlag({ "provider-timeout-ms": "-5" })).toEqual({
      error: "--provider-timeout-ms must be a positive integer (milliseconds)",
    });
  });

  it("merges flags over config values", () => {
    expect(
      mergeLoopGuardConfig(
        { maxIdenticalRefusals: 7, maxIdenticalErrors: 8 },
        { maxIdenticalRefusals: 3 },
      ),
    ).toEqual({ maxIdenticalRefusals: 3, maxIdenticalErrors: 8 });
  });

  it("treats --no-mcp as a boolean switch that does not eat the prompt", () => {
    const parsed = parseFlags(["--no-mcp", "prompt"]);
    expect(parsed.flags["no-mcp"]).toBe(true);
    expect(parsed.positionals).toEqual(["prompt"]);
    expect(parsed.unknownFlags).toEqual([]);
  });
});

describe("loop-guard and timeout config/env", () => {
  it("reads loopGuard and providerTimeoutMs from project config", async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    writeFileSync(
      join(cwd, ".dirgha", "config.json"),
      JSON.stringify({
        loopGuard: { maxIdenticalRefusals: 7, maxIdenticalErrors: 9 },
        providerTimeoutMs: 180000,
      }),
      "utf8",
    );
    const config = await loadConfig(cwd);
    expect(config.loopGuard).toEqual({
      maxIdenticalRefusals: 7,
      maxIdenticalErrors: 9,
    });
    expect(config.providerTimeoutMs).toBe(180000);
  });

  it("reads DIRGHA_LOOP_GUARD_* and DIRGHA_PROVIDER_TIMEOUT_MS env overrides", async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    writeFileSync(
      join(cwd, ".dirgha", "config.json"),
      JSON.stringify({
        loopGuard: { maxIdenticalRefusals: 7, contentPrefixLen: 120 },
        providerTimeoutMs: 180000,
      }),
      "utf8",
    );
    setEnv("DIRGHA_LOOP_GUARD_MAX_IDENTICAL_REFUSALS", "10");
    setEnv("DIRGHA_LOOP_GUARD_MAX_IDENTICAL_ERRORS", "11");
    setEnv("DIRGHA_LOOP_GUARD_MAX_REPEATED_TOOL_CALLS", "12");
    setEnv("DIRGHA_LOOP_GUARD_MAX_IDENTICAL_CONTENT_REPEATS", "13");
    setEnv("DIRGHA_LOOP_GUARD_MAX_TURNS_WITHOUT_PROGRESS", "4");
    setEnv("DIRGHA_LOOP_GUARD_MAX_NO_PROGRESS_TURNS", "5");
    setEnv("DIRGHA_PROVIDER_TIMEOUT_MS", "240000");
    const config = await loadConfig(cwd);
    expect(config.loopGuard).toEqual({
      maxIdenticalRefusals: 10,
      maxIdenticalErrors: 11,
      maxRepeatedToolCalls: 12,
      maxIdenticalContentRepeats: 13,
      maxTurnsWithoutProgress: 4,
      maxNoProgressTurns: 5,
      // Config-only keys survive the env merge.
      contentPrefixLen: 120,
    });
    expect(config.providerTimeoutMs).toBe(240000);
  });

  it("ignores malformed env values instead of partially parsing them", async () => {
    const cwd = tempDir();
    setEnv("DIRGHA_LOOP_GUARD_MAX_IDENTICAL_REFUSALS", "12abc");
    setEnv("DIRGHA_PROVIDER_TIMEOUT_MS", "240000ms");
    const config = await loadConfig(cwd);
    expect(config.loopGuard).toBeUndefined();
    expect(config.providerTimeoutMs).toBeUndefined();
  });

  it("drops invalid config values instead of disabling the guard", async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    writeFileSync(
      join(cwd, ".dirgha", "config.json"),
      JSON.stringify({
        loopGuard: { maxIdenticalRefusals: 0, maxIdenticalErrors: "lots", maxNoProgressTurns: 4 },
        providerTimeoutMs: -1,
      }),
      "utf8",
    );
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const config = await loadConfig(cwd);
      expect(config.loopGuard).toEqual({ maxNoProgressTurns: 4 });
      expect(config.providerTimeoutMs).toBeUndefined();
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
