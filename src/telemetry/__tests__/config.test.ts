import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ENDPOINT,
  auditSyncEnabledFor,
  readTelemetryConfig,
  resolveGatewayBase,
  telemetryHardDisabled,
  telemetrySubcommand,
  writeTelemetryConfig,
} from "../../cli/subcommands/telemetry.js";
import { askTelemetryConsent } from "../../cli/flows/wizard.js";

const dirghaDir = join(homedir(), ".dirgha");
const configFile = join(dirghaDir, "config.json");
const idFile = join(dirghaDir, "telemetry-id");

function writeConfig(telemetry: Record<string, unknown>, sessionId?: string): void {
  mkdirSync(dirghaDir, { recursive: true });
  writeFileSync(configFile, JSON.stringify({ telemetry }), "utf8");
  if (sessionId) writeFileSync(idFile, sessionId, "utf8");
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const savedEnv = {
  DIRGHA_TELEMETRY: process.env.DIRGHA_TELEMETRY,
};

beforeEach(() => {
  rmSync(dirghaDir, { recursive: true, force: true });
  delete process.env.DIRGHA_TELEMETRY;
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dirghaDir, { recursive: true, force: true });
  if (savedEnv.DIRGHA_TELEMETRY === undefined) delete process.env.DIRGHA_TELEMETRY;
  else process.env.DIRGHA_TELEMETRY = savedEnv.DIRGHA_TELEMETRY;
});

describe("telemetryHardDisabled", () => {
  it("recognises only 0, false and off (case-insensitive)", () => {
    expect(telemetryHardDisabled({})).toBe(false);
    expect(telemetryHardDisabled({ DIRGHA_TELEMETRY: "1" })).toBe(false);
    expect(telemetryHardDisabled({ DIRGHA_TELEMETRY: "true" })).toBe(false);
    expect(telemetryHardDisabled({ DIRGHA_TELEMETRY: "" })).toBe(false);
    expect(telemetryHardDisabled({ DIRGHA_TELEMETRY: "0" })).toBe(true);
    expect(telemetryHardDisabled({ DIRGHA_TELEMETRY: "false" })).toBe(true);
    expect(telemetryHardDisabled({ DIRGHA_TELEMETRY: "FALSE" })).toBe(true);
    expect(telemetryHardDisabled({ DIRGHA_TELEMETRY: "off" })).toBe(true);
    expect(telemetryHardDisabled({ DIRGHA_TELEMETRY: " Off " })).toBe(true);
  });
});

describe("readTelemetryConfig", () => {
  it("defaults to disabled with the documented endpoint", () => {
    const cfg = readTelemetryConfig();
    expect(cfg.enabled).toBe(false);
    expect(cfg.endpoint).toBe(DEFAULT_ENDPOINT);
    expect(cfg.endpoint).toBe("https://t.dirgha.ai/v1/cli");
    expect(cfg.hardDisabled).toBe(false);
  });

  it("reflects an endpoint override", () => {
    writeConfig({ enabled: false, endpoint: "https://collector.example.test/events" });
    expect(readTelemetryConfig().endpoint).toBe(
      "https://collector.example.test/events",
    );
  });

  it("reflects the env hard-off even when config says enabled", () => {
    writeConfig({ enabled: true }, "anon-session-123");
    expect(readTelemetryConfig().enabled).toBe(true);

    process.env.DIRGHA_TELEMETRY = "0";
    const cfg = readTelemetryConfig();
    expect(cfg.enabled).toBe(false);
    expect(cfg.hardDisabled).toBe(true);

    process.env.DIRGHA_TELEMETRY = "off";
    expect(readTelemetryConfig().enabled).toBe(false);

    delete process.env.DIRGHA_TELEMETRY;
    expect(readTelemetryConfig().enabled).toBe(true);
  });
});

describe("audit sync opt-in config", () => {
  it("defaults to no gateway opt-ins", () => {
    const cfg = readTelemetryConfig();
    expect(cfg.auditSyncGateways).toEqual({});
    expect(auditSyncEnabledFor("https://api.dirgha.ai", cfg)).toBe(false);
  });

  it("resolves the gateway base from DIRGHA_GATEWAY_URL and normalises slashes", () => {
    expect(resolveGatewayBase({})).toBe("https://api.dirgha.ai");
    expect(
      resolveGatewayBase({ DIRGHA_GATEWAY_URL: "https://gw.example.test///" }),
    ).toBe("https://gw.example.test");
  });

  it("preserves gateway opt-ins when patching other fields", () => {
    writeConfig({
      enabled: true,
      auditSync: { gateways: { "https://api.dirgha.ai": true } },
    });
    writeTelemetryConfig({ endpoint: "https://collector.example.test/v1/cli" });
    const cfg = readTelemetryConfig();
    expect(cfg.endpoint).toBe("https://collector.example.test/v1/cli");
    expect(cfg.auditSyncGateways).toEqual({ "https://api.dirgha.ai": true });
  });

  it("requires both the toggle and the per-gateway flag", () => {
    const base = {
      endpoint: DEFAULT_ENDPOINT,
      sessionId: "",
      hardDisabled: false,
    };
    expect(
      auditSyncEnabledFor("https://api.dirgha.ai", {
        ...base,
        enabled: true,
        auditSyncGateways: {},
      }),
    ).toBe(false);
    expect(
      auditSyncEnabledFor("https://api.dirgha.ai", {
        ...base,
        enabled: false,
        auditSyncGateways: { "https://api.dirgha.ai": true },
      }),
    ).toBe(false);
    expect(
      auditSyncEnabledFor("https://api.dirgha.ai", {
        ...base,
        enabled: true,
        auditSyncGateways: { "https://api.dirgha.ai": true },
      }),
    ).toBe(true);
    expect(
      auditSyncEnabledFor("https://api.dirgha.ai", {
        ...base,
        enabled: true,
        hardDisabled: true,
        auditSyncGateways: { "https://api.dirgha.ai": true },
      }),
    ).toBe(false);
  });
});

describe("telemetry subcommand env override messaging", () => {
  it("status reports disabled by environment", async () => {
    writeConfig({ enabled: true }, "anon-session-123");
    process.env.DIRGHA_TELEMETRY = "0";
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    await expect(telemetrySubcommand.run(["status"])).resolves.toBe(0);
    const out = stripAnsi(chunks.join(""));
    expect(out).toContain("disabled by environment");
    expect(out).toContain("DIRGHA_TELEMETRY");
    expect(out).not.toContain("ENABLED");
  });

  it("enable persists the preference and explains the env override", async () => {
    process.env.DIRGHA_TELEMETRY = "false";
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    await expect(telemetrySubcommand.run(["enable"])).resolves.toBe(0);
    const saved = JSON.parse(readFileSync(configFile, "utf8")) as {
      telemetry?: { enabled?: boolean };
    };
    expect(saved.telemetry?.enabled).toBe(true);
    const out = stripAnsi(chunks.join(""));
    expect(out).toContain("DIRGHA_TELEMETRY");
    expect(out.toLowerCase()).toContain("forcing it off");
  });
});

describe("wizard telemetry consent prompt", () => {
  it("does not prompt and writes no consentSeen when hard-off is set", async () => {
    process.env.DIRGHA_TELEMETRY = "0";
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const question = vi.fn();
    await askTelemetryConsent({ question } as any);
    expect(question).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(existsSync(configFile)).toBe(false);
  });

  it("still prompts and records consentSeen when not hard-off", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const question = vi.fn((_q: string, cb: (answer: string) => void) => {
      cb("n");
    });
    await askTelemetryConsent({ question } as any);
    expect(question).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(readFileSync(configFile, "utf8")) as {
      telemetry?: { consentSeen?: boolean; enabled?: boolean };
    };
    expect(saved.telemetry?.consentSeen).toBe(true);
    expect(saved.telemetry?.enabled).toBe(false);
  });

  it("answering y opts the current gateway in to audit sync; n leaves it off", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const yes = vi.fn((_q: string, cb: (answer: string) => void) => {
      cb("y");
    });
    await askTelemetryConsent({ question: yes } as any);
    let saved = JSON.parse(readFileSync(configFile, "utf8")) as {
      telemetry?: {
        enabled?: boolean;
        auditSync?: { gateways?: Record<string, boolean> };
      };
    };
    expect(saved.telemetry?.enabled).toBe(true);
    expect(saved.telemetry?.auditSync?.gateways).toEqual({
      "https://api.dirgha.ai": true,
    });

    rmSync(dirghaDir, { recursive: true, force: true });
    const no = vi.fn((_q: string, cb: (answer: string) => void) => {
      cb("n");
    });
    await askTelemetryConsent({ question: no } as any);
    saved = JSON.parse(readFileSync(configFile, "utf8")) as typeof saved;
    expect(saved.telemetry?.enabled).toBe(false);
    expect(saved.telemetry?.auditSync).toBeUndefined();
  });
});
