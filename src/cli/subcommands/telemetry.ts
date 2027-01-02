/**
 * `dirgha telemetry` — anonymous usage opt-in and gateway audit-sync opt-in.
 *
 * Subcommands:
 *   status               Print enabled/disabled, endpoint, session-id tail, audit-sync state.
 *   enable               Opt in (writes ~/.dirgha/config.json telemetry.enabled = true and
 *                        opts the current gateway in to audit sync).
 *   disable              Opt out (default). Also clears every gateway audit-sync opt-in.
 *   endpoint <url>       Override the upload endpoint.
 *
 * Privacy policy: docs/privacy/CLI-TELEMETRY.md
 *
 * Default behaviour: telemetry is OFF until the user explicitly runs
 * `dirgha telemetry enable` OR responds 'y' to the first-run consent
 * prompt. Audit sync to a gateway is off by default too: it runs only
 * when telemetry is enabled AND the current gateway base URL is opted in
 * under `telemetry.auditSync.gateways`. We NEVER send prompts, responses,
 * file contents, or keys in the usage ping.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { stdout } from "node:process";
import { style, defaultTheme } from "../../tui/theme.js";

const T = defaultTheme;
const ok = (s: string): string => style(T.success, s);
const accent = (s: string): string => style(T.accent, s);
const muted = (s: string): string => style(T.muted, s);
import type { Subcommand } from "./index.js";

export const DEFAULT_ENDPOINT = "https://t.dirgha.ai/v1/cli";
export const DEFAULT_GATEWAY_URL = "https://api.dirgha.ai";

export interface TelemetryConfig {
  enabled: boolean;
  endpoint: string;
  sessionId: string;
  consentSeen?: boolean;
  hardDisabled: boolean;
  /** Per-gateway audit-sync opt-ins, keyed by normalised gateway base URL. */
  auditSyncGateways: Record<string, boolean>;
}

export interface TelemetryConfigPatch {
  enabled?: boolean;
  endpoint?: string;
  consentSeen?: boolean;
  auditSyncGateways?: Record<string, boolean>;
}

/**
 * Hard environment kill switch. `DIRGHA_TELEMETRY=0` (or `false` / `off`,
 * case-insensitive) forces telemetry off even when `~/.dirgha/config.json`
 * says enabled. It also suppresses the first-run consent prompt and stops
 * gateway audit sync.
 */
export function telemetryHardDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.DIRGHA_TELEMETRY;
  if (typeof raw !== "string") return false;
  const value = raw.trim().toLowerCase();
  return value === "0" || value === "false" || value === "off";
}

/** Normalise a gateway base URL: trim and drop trailing slashes. */
export function normalizeGatewayBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** The gateway base URL audit sync would talk to right now. */
export function resolveGatewayBase(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = env.DIRGHA_GATEWAY_URL;
  const base =
    typeof raw === "string" && raw.trim().length > 0
      ? raw.trim()
      : DEFAULT_GATEWAY_URL;
  return normalizeGatewayBase(base);
}

function configPath(): string {
  return join(homedir(), ".dirgha", "config.json");
}

function idPath(): string {
  return join(homedir(), ".dirgha", "telemetry-id");
}

function readGatewayOptIns(raw: any): Record<string, boolean> {
  const gateways = raw?.telemetry?.auditSync?.gateways;
  const out: Record<string, boolean> = {};
  if (!gateways || typeof gateways !== "object" || Array.isArray(gateways)) {
    return out;
  }
  for (const [key, value] of Object.entries(gateways)) {
    if (typeof value !== "boolean") continue;
    const normalized = normalizeGatewayBase(key);
    if (normalized.length > 0) out[normalized] = value;
  }
  return out;
}

/** Read the current telemetry config, defaulting to opt-out. */
export function readTelemetryConfig(): TelemetryConfig {
  const cfgFile = configPath();
  let raw: any = {};
  try {
    if (existsSync(cfgFile)) raw = JSON.parse(readFileSync(cfgFile, "utf8"));
  } catch {
    /* corrupt config = opt-out */
  }
  const t = raw.telemetry ?? {};
  let sessionId = "";
  try {
    if (existsSync(idPath())) sessionId = readFileSync(idPath(), "utf8").trim();
  } catch {
    /* */
  }
  const hardDisabled = telemetryHardDisabled();
  return {
    enabled: t.enabled === true && !hardDisabled,
    endpoint:
      typeof t.endpoint === "string" && t.endpoint.length > 0
        ? t.endpoint
        : DEFAULT_ENDPOINT,
    sessionId,
    hardDisabled,
    auditSyncGateways: readGatewayOptIns(raw),
  };
}

/**
 * Whether audit sync may send to `gateway` right now. Requires both the
 * telemetry toggle (enabled, not hard-disabled) and an explicit opt-in
 * for that gateway base URL.
 */
export function auditSyncEnabledFor(
  gateway: string,
  cfg: TelemetryConfig = readTelemetryConfig(),
): boolean {
  if (cfg.hardDisabled || cfg.enabled !== true) return false;
  return cfg.auditSyncGateways[normalizeGatewayBase(gateway)] === true;
}

/** Persist a telemetry config patch. Always writes to ~/.dirgha/config.json. */
export function writeTelemetryConfig(patch: TelemetryConfigPatch): void {
  const dir = join(homedir(), ".dirgha");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cfgFile = configPath();
  let raw: any = {};
  try {
    if (existsSync(cfgFile)) raw = JSON.parse(readFileSync(cfgFile, "utf8"));
  } catch {
    /* */
  }
  const prev =
    raw.telemetry && typeof raw.telemetry === "object" ? raw.telemetry : {};
  const next: any = { ...prev };
  next.enabled = patch.enabled ?? prev.enabled ?? false;
  next.endpoint = patch.endpoint ?? prev.endpoint ?? DEFAULT_ENDPOINT;
  next.consentSeen = patch.consentSeen ?? prev.consentSeen;
  if (patch.auditSyncGateways !== undefined) {
    next.auditSync = { gateways: { ...patch.auditSyncGateways } };
  } else if (prev.auditSync !== undefined) {
    next.auditSync = prev.auditSync;
  }
  raw.telemetry = next;
  writeFileSync(cfgFile, JSON.stringify(raw, null, 2), { encoding: "utf8", mode: 0o600 });
  // Mint sessionId on first opt-in; keep across subsequent toggles.
  if (raw.telemetry.enabled && !existsSync(idPath())) {
    writeFileSync(idPath(), `anon-${randomUUID()}`, { encoding: "utf8", mode: 0o600 });
  }
}

function maskedSession(id: string): string {
  if (!id) return "(none — generated on first opt-in)";
  if (id.length <= 12) return id;
  return `${id.slice(0, 5)}…${id.slice(-4)}`;
}

async function runStatus(): Promise<number> {
  const cfg = readTelemetryConfig();
  const gateway = resolveGatewayBase();
  const auditOn = auditSyncEnabledFor(gateway, cfg);
  stdout.write(`${accent("Telemetry")}\n`);
  stdout.write(
    `  state:      ${
      cfg.hardDisabled
        ? muted("disabled by environment (DIRGHA_TELEMETRY overrides config)")
        : cfg.enabled
          ? ok("ENABLED")
          : muted("disabled (opt-out, default)")
    }\n`,
  );
  stdout.write(
    `  endpoint:   ${cfg.endpoint}${cfg.endpoint === DEFAULT_ENDPOINT ? muted(" (default)") : ""}\n`,
  );
  stdout.write(`  session id: ${maskedSession(cfg.sessionId)}\n`);
  stdout.write(
    `  audit sync: ${
      auditOn
        ? ok(`ON for ${gateway} while logged in`)
        : cfg.hardDisabled
          ? muted("off (DIRGHA_TELEMETRY overrides config)")
          : cfg.enabled
            ? muted(
                `off for ${gateway} (not opted in; run \`dirgha telemetry enable\` with this gateway)`,
              )
            : muted(
                `off (opt-in required; \`dirgha telemetry enable\` opts in ${gateway})`,
              )
    }\n`,
  );
  stdout.write(`\n`);
  stdout.write(`Privacy policy: ${accent("docs/privacy/CLI-TELEMETRY.md")}\n`);
  stdout.write(
    `Toggle: ${accent("dirgha telemetry enable")} | ${accent("dirgha telemetry disable")}\n`,
  );
  return 0;
}

async function runEnable(): Promise<number> {
  const gateway = resolveGatewayBase();
  const current = readTelemetryConfig();
  writeTelemetryConfig({
    enabled: true,
    auditSyncGateways: { ...current.auditSyncGateways, [gateway]: true },
  });
  const cfg = readTelemetryConfig();
  if (cfg.hardDisabled) {
    stdout.write(
      `${ok("✓")} telemetry preference saved as enabled, but DIRGHA_TELEMETRY is currently forcing it off.\n`,
    );
    stdout.write(
      `  Unset DIRGHA_TELEMETRY (or set it to 1) to activate telemetry.\n`,
    );
    stdout.write(`  Disable any time: dirgha telemetry disable\n`);
    return 0;
  }
  stdout.write(
    `${ok("✓")} telemetry enabled. session ${maskedSession(cfg.sessionId)} will be sent.\n`,
  );
  stdout.write(
    `  We never send: prompts, responses, file contents, API keys.\n`,
  );
  stdout.write(
    `  We send: version, OS, Node version, command name, error class.\n`,
  );
  stdout.write(
    `  Audit sync: on for ${gateway} while you are logged in (each turn's audit records: tool, action, resource path, decision, masked inputs).\n`,
  );
  stdout.write(`  Disable any time: dirgha telemetry disable\n`);
  return 0;
}

async function runDisable(): Promise<number> {
  writeTelemetryConfig({ enabled: false, auditSyncGateways: {} });
  stdout.write(
    `${ok("✓")} telemetry disabled. Usage telemetry and gateway audit sync are off.\n`,
  );
  return 0;
}

async function runEndpoint(url: string): Promise<number> {
  if (!url || !/^https?:\/\//.test(url)) {
    stdout.write(
      `Usage: dirgha telemetry endpoint <https://collector.example/v1/cli>\n`,
    );
    return 1;
  }
  writeTelemetryConfig({ endpoint: url });
  stdout.write(`${ok("✓")} telemetry endpoint set to ${url}\n`);
  return 0;
}

export const telemetrySubcommand: Subcommand = {
  name: "telemetry",
  description: "Manage anonymous usage telemetry and gateway audit sync (default: OFF)",
  async run(argv: string[]): Promise<number> {
    const [verb, ...rest] = argv;
    if (argv.includes("--help") || argv.includes("-h") || verb === "help") {
      stdout.write(
        `Usage: dirgha telemetry <status|enable|disable|endpoint <url>>\n`,
      );
      stdout.write(
        `  enable   opt in to the usage ping and audit sync for the current gateway\n`,
      );
      stdout.write(`  disable  opt out of both (default)\n`);
      stdout.write(`Privacy: docs/privacy/CLI-TELEMETRY.md\n`);
      return 0;
    }
    switch (verb) {
      case undefined:
      case "":
      case "status":
        return runStatus();
      case "enable":
        return runEnable();
      case "disable":
        return runDisable();
      case "endpoint":
        return runEndpoint(rest[0] ?? "");
      default:
        stdout.write(
          `Usage: dirgha telemetry <status|enable|disable|endpoint <url>>\n`,
        );
        stdout.write(`Privacy: docs/privacy/CLI-TELEMETRY.md\n`);
        return 1;
    }
  },
};
