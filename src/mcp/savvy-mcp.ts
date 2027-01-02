/**
 * Opt-in Savvy computer-use MCP integration.
 *
 * Default OFF: with no `savvy.enabled === true` entry in
 * `~/.dirgha/config.json`, nothing is detected, injected, spawned or
 * installed. When the user explicitly opts in via `dirgha savvy enable`
 * and no explicit `savvy` MCP server is configured, the lazy MCP loader
 * injects a stdio spec `{ command: <detected savvy>, args: ["mcp"]... }`
 * with the 120 s per-request timeout computer-use turns need.
 *
 * This module only reads files and scans PATH entries — it never executes
 * the detected binary or user input.
 */

import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { McpServerSpec } from "./loader.js";

export const SAVVY_MCP_SERVER_NAME = "savvy";
/** Computer-use turns exceed the 30 s default; Savvy gets 120 s. */
export const SAVVY_MCP_TIMEOUT_MS = 120_000;
export const SAVVY_INSTALL_HINT = "pip install dirgha-savvy";

export interface SavvyDetection {
  installed: boolean;
  /** Absolute path to the detected executable, or null when missing. */
  command: string | null;
  source: "env" | "config" | "path" | null;
}

export interface SavvyDetectionOptions {
  /** Injectable environment for tests (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** Injectable platform for tests (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Config file to read `savvy.bin` from (defaults to ~/.dirgha/config.json). */
  configPath?: string;
}

/** Path of the user-level CLI config that holds the Savvy preference. */
export function savvyConfigPath(): string {
  return join(homedir(), ".dirgha", "config.json");
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the recorded `savvy.bin` executable path from `~/.dirgha/config.json`.
 * Missing, unreadable, malformed or non-string values mean no recorded path.
 */
export function readSavvyBin(configPath: string = savvyConfigPath()): string | null {
  try {
    if (!existsSync(configPath)) return null;
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const savvy = (parsed as Record<string, unknown>).savvy;
    if (!savvy || typeof savvy !== "object" || Array.isArray(savvy)) {
      return null;
    }
    const bin = (savvy as Record<string, unknown>).bin;
    return typeof bin === "string" && bin.trim() !== "" ? bin.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Locate the Savvy executable without executing anything.
 *
 * `SAVVY_BIN` is an authoritative override: when set, only that path is
 * checked (a broken override reports "not installed" rather than silently
 * falling back to a different binary). Otherwise a `savvy.bin` path recorded
 * by `dirgha computer setup` is used when it still points at an executable,
 * then PATH is scanned for `savvy` (and `savvy.exe` on Windows).
 */
export function detectSavvy(opts: SavvyDetectionOptions = {}): SavvyDetection {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;

  const override = env.SAVVY_BIN?.trim();
  if (override) {
    return isExecutableFile(override, platform)
      ? { installed: true, command: override, source: "env" }
      : { installed: false, command: null, source: null };
  }

  const recorded = readSavvyBin(opts.configPath);
  if (recorded && isExecutableFile(recorded, platform)) {
    return { installed: true, command: recorded, source: "config" };
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  const names = platform === "win32" ? ["savvy.exe", "savvy"] : ["savvy"];
  for (const rawDir of pathVar.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) {
        return { installed: true, command: candidate, source: "path" };
      }
    }
  }
  return { installed: false, command: null, source: null };
}

/**
 * Read the Savvy opt-in flag from `~/.dirgha/config.json`.
 * Missing, unreadable, malformed or non-boolean values mean disabled.
 */
export function readSavvyEnabled(configPath: string = savvyConfigPath()): boolean {
  try {
    if (!existsSync(configPath)) return false;
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const savvy = (parsed as Record<string, unknown>).savvy;
    if (!savvy || typeof savvy !== "object" || Array.isArray(savvy)) {
      return false;
    }
    return (savvy as Record<string, unknown>).enabled === true;
  } catch {
    return false;
  }
}

export interface SavvyEngineConfig {
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
}

/**
 * Read the engine model selection (`savvy.model`, `savvy.baseUrl`,
 * `savvy.apiKeyEnv`) written by `dirgha computer setup`; absent or malformed
 * fields are simply omitted.
 */
export function readSavvyEngineConfig(
  configPath: string = savvyConfigPath(),
): SavvyEngineConfig {
  let savvy: Record<string, unknown> = {};
  try {
    const parsed: unknown = existsSync(configPath)
      ? JSON.parse(readFileSync(configPath, "utf8"))
      : null;
    const section =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).savvy
        : null;
    if (section && typeof section === "object" && !Array.isArray(section)) {
      savvy = section as Record<string, unknown>;
    }
  } catch {
    savvy = {};
  }
  const pick = (key: string): string | undefined => {
    const value = savvy[key];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  };
  const model = pick("model");
  const baseUrl = pick("baseUrl");
  const apiKeyEnv = pick("apiKeyEnv");
  return {
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
  };
}

export interface SavvyInjectionOptions extends SavvyDetectionOptions {
  enabled: boolean;
}

export interface SavvyInjectionResult {
  specs: Record<string, McpServerSpec>;
  injected: boolean;
  /** Honest one-line warning when enabled but the executable is missing. */
  warning?: string;
}

/**
 * Apply the opt-in Savvy MCP spec to the merged server map.
 *
 * - disabled -> unchanged, and detection is skipped entirely
 * - an explicit `savvy` entry (persisted/project/config) is never overridden
 * - enabled but executable missing -> unchanged + warning, never throws
 * - enabled + executable present -> injects stdio `savvy` with 120 s timeout
 */
export function applySavvyMcpInjection(
  merged: Record<string, McpServerSpec>,
  opts: SavvyInjectionOptions,
): SavvyInjectionResult {
  if (!opts.enabled) return { specs: merged, injected: false };

  if (Object.prototype.hasOwnProperty.call(merged, SAVVY_MCP_SERVER_NAME)) {
    return { specs: merged, injected: false };
  }

  const detection = detectSavvy(opts);
  if (!detection.installed || !detection.command) {
    return {
      specs: merged,
      injected: false,
      warning:
        `Savvy is enabled in config but no 'savvy' executable was found ` +
        `(run '${SAVVY_INSTALL_HINT}' or set SAVVY_BIN); skipping Savvy MCP server.`,
    };
  }

  return {
    specs: {
      ...merged,
      [SAVVY_MCP_SERVER_NAME]: {
        command: detection.command,
        args: ["mcp"],
        timeoutMs: SAVVY_MCP_TIMEOUT_MS,
      },
    },
    injected: true,
  };
}
