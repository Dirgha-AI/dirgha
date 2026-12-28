/**
 * `dirgha savvy` — explicit opt-in for the Savvy computer-use MCP server.
 *
 * Subcommands:
 *   status [--json]   Report enabled/installed/executable/config path + hint.
 *   enable            Persist `savvy.enabled = true` (never auto-installs).
 *   disable           Persist `savvy.enabled = false` (idempotent).
 *
 * Default is OFF: no `savvy` entry in `~/.dirgha/config.json` means
 * disabled. Enabling only records the preference; the MCP server is
 * injected lazily on the next session's first MCP tool use when the
 * executable is present. No background service, no automatic install.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand } from "./index.js";
import {
  SAVVY_INSTALL_HINT,
  SAVVY_MCP_TIMEOUT_MS,
  detectSavvy,
  readSavvyEnabled,
  savvyConfigPath,
  type SavvyDetectionOptions,
} from "../../mcp/savvy-mcp.js";

export interface SavvyStatus {
  enabled: boolean;
  installed: boolean;
  command: string | null;
  source: "env" | "config" | "path" | null;
  configPath: string;
  hint: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface SavvyConfigPatch {
  enabled?: boolean;
  model?: string;
  baseUrl?: string;
  /** Environment variable name; null removes a previously recorded name. */
  apiKeyEnv?: string | null;
  bin?: string;
}

/**
 * Persist Savvy keys into `~/.dirgha/config.json`, preserving every other
 * key (including sibling keys inside `savvy`). Malformed JSON is tolerated:
 * a warning is written to stderr and the file is rewritten with a valid
 * object. The write goes through a temp file + rename.
 */
export function writeSavvyConfig(
  patch: SavvyConfigPatch,
  configPath: string = savvyConfigPath(),
): void {
  const cfgPath = configPath;
  const dir = dirname(cfgPath);
  mkdirSync(dir, { recursive: true });

  let raw: Record<string, unknown> = {};
  let malformed = false;
  try {
    if (existsSync(cfgPath)) {
      const parsed: unknown = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (isPlainObject(parsed)) raw = parsed;
      else malformed = true;
    }
  } catch {
    malformed = true;
  }
  if (malformed) {
    stderr.write(
      `[dirgha] warning: ${cfgPath} was malformed; rewriting it with the savvy preference.\n`,
    );
  }

  const existingSavvy = isPlainObject(raw.savvy) ? raw.savvy : {};
  const nextSavvy: Record<string, unknown> = { ...existingSavvy };
  if (patch.enabled !== undefined) nextSavvy.enabled = patch.enabled;
  if (patch.model !== undefined) nextSavvy.model = patch.model;
  if (patch.baseUrl !== undefined) nextSavvy.baseUrl = patch.baseUrl;
  if (patch.apiKeyEnv === null) delete nextSavvy.apiKeyEnv;
  else if (patch.apiKeyEnv !== undefined) nextSavvy.apiKeyEnv = patch.apiKeyEnv;
  if (patch.bin !== undefined) nextSavvy.bin = patch.bin;
  raw.savvy = nextSavvy;

  const tmpPath = join(dir, `.config.json.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmpPath, JSON.stringify(raw, null, 2), "utf8");
  renameSync(tmpPath, cfgPath);
}

/** Persist `savvy.enabled` into `~/.dirgha/config.json`. */
export function writeSavvyEnabled(enabled: boolean): void {
  writeSavvyConfig({ enabled });
}

/** Compute the current Savvy status without executing anything. */
export function getSavvyStatus(opts: SavvyDetectionOptions = {}): SavvyStatus {
  const configPath = savvyConfigPath();
  const enabled = readSavvyEnabled(configPath);
  const detection = detectSavvy(opts);
  const hint =
    enabled && !detection.installed
      ? `Savvy is enabled but not installed. Run 'dirgha computer setup' for the one-step install, or install it with: ${SAVVY_INSTALL_HINT} (or set SAVVY_BIN to the executable).`
      : null;
  return {
    enabled,
    installed: detection.installed,
    command: detection.command,
    source: detection.source,
    configPath,
    hint,
  };
}

function formatStatus(status: SavvyStatus): string {
  const lines = [
    "Savvy (computer-use MCP)",
    `  enabled:   ${status.enabled ? "yes" : "no (default off)"}`,
    `  installed: ${
      status.installed
        ? `yes (${status.command}${status.source ? `, via ${status.source}` : ""})`
        : "no"
    }`,
    `  config:    ${status.configPath}`,
  ];
  if (status.hint) {
    lines.push(`  next step: ${status.hint}`);
  } else if (!status.enabled) {
    lines.push(
      `  next step: run 'dirgha savvy enable' to opt in (Savvy install: ${SAVVY_INSTALL_HINT})`,
    );
  } else {
    lines.push(
      `  next step: Savvy MCP will be injected on the next session's first MCP tool use (args: mcp, timeoutMs: ${SAVVY_MCP_TIMEOUT_MS}).`,
    );
  }
  return lines.join("\n") + "\n";
}

function writeUsage(): void {
  stdout.write(
    [
      "Usage: dirgha savvy <status|enable|disable>",
      "  status [--json]   Show Savvy opt-in state, detected executable and config path",
      "  enable            Opt in to the Savvy MCP server (default: OFF; never auto-installs)",
      "  disable           Opt out and keep Savvy from starting",
      "",
      `Install Savvy separately with: ${SAVVY_INSTALL_HINT} (or set SAVVY_BIN)`,
    ].join("\n") + "\n",
  );
}

async function runStatus(argv: string[]): Promise<number> {
  const status = getSavvyStatus();
  if (argv.includes("--json")) {
    stdout.write(JSON.stringify(status, null, 2) + "\n");
  } else {
    stdout.write(formatStatus(status));
  }
  return 0;
}

async function runEnable(argv: string[]): Promise<number> {
  writeSavvyEnabled(true);
  const status = getSavvyStatus();
  if (argv.includes("--json")) {
    stdout.write(JSON.stringify(status, null, 2) + "\n");
    return 0;
  }
  stdout.write(`Savvy enabled in ${status.configPath}.\n`);
  if (!status.installed) {
    stdout.write(
      "Note: no Savvy executable was found, so nothing will be started yet. Dirgha does not install it automatically.\n",
    );
    stdout.write(
      `Install it with: ${SAVVY_INSTALL_HINT} (or set SAVVY_BIN), then run 'dirgha savvy status'.\n`,
    );
  } else {
    stdout.write(
      `Detected Savvy at ${status.command}. It will be injected as the 'savvy' MCP server (args: mcp, timeoutMs: ${SAVVY_MCP_TIMEOUT_MS}) on the next session.\n`,
    );
  }
  stdout.write("Disable any time: dirgha savvy disable\n");
  return 0;
}

async function runDisable(argv: string[]): Promise<number> {
  writeSavvyEnabled(false);
  const status = getSavvyStatus();
  if (argv.includes("--json")) {
    stdout.write(JSON.stringify(status, null, 2) + "\n");
    return 0;
  }
  stdout.write(
    `Savvy disabled in ${status.configPath}. No Savvy process will be started.\n`,
  );
  return 0;
}

export const savvySubcommand: Subcommand = {
  name: "savvy",
  description: "Opt-in Savvy computer-use MCP integration (default: OFF)",
  async run(argv: string[]): Promise<number> {
    if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
      writeUsage();
      return 0;
    }
    const verb = argv.find((a) => !a.startsWith("-")) ?? "status";
    switch (verb) {
      case "status":
        return runStatus(argv);
      case "enable":
        return runEnable(argv);
      case "disable":
        return runDisable(argv);
      default:
        writeUsage();
        return 1;
    }
  },
};
