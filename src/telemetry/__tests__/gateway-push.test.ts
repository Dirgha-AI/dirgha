import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createAuditLog, drainPending } from "../../safety/audit-log.js";
import {
  auditSyncAllowed,
  flushAuditEntries,
  pushAuditEntries,
} from "../gateway-push.js";
import {
  auditSyncEnabledFor,
  readTelemetryConfig,
  telemetrySubcommand,
} from "../../cli/subcommands/telemetry.js";

const dirghaDir = join(homedir(), ".dirgha");
const configFile = join(dirghaDir, "config.json");
const credentialsFile = join(dirghaDir, "credentials.json");

function writeConfig(telemetry: Record<string, unknown>): void {
  mkdirSync(dirghaDir, { recursive: true });
  writeFileSync(configFile, JSON.stringify({ telemetry }), "utf8");
}

function writeLogin(token = "test-token"): void {
  mkdirSync(dirghaDir, { recursive: true });
  writeFileSync(
    credentialsFile,
    JSON.stringify({
      token,
      userId: "user-1",
      email: "user@example.test",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
    "utf8",
  );
}

function stubOkFetch() {
  const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

let auditDir = "";

async function recordAuditEntry(sessionId = "sess-1"): Promise<void> {
  const log = createAuditLog({ directory: auditDir });
  await log.record(
    "policy_decision",
    { tool: "bash", action: "exec", resource: "/repo", decision: "allow" },
    sessionId,
  );
}

const savedEnv = {
  DIRGHA_TELEMETRY: process.env.DIRGHA_TELEMETRY,
  DIRGHA_GATEWAY_URL: process.env.DIRGHA_GATEWAY_URL,
};
const savedFetch = globalThis.fetch;

beforeEach(async () => {
  rmSync(dirghaDir, { recursive: true, force: true });
  delete process.env.DIRGHA_TELEMETRY;
  delete process.env.DIRGHA_GATEWAY_URL;
  auditDir = mkdtempSync(join(tmpdir(), "dirgha-audit-sync-"));
  await drainPending();
});

afterEach(async () => {
  await drainPending();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  globalThis.fetch = savedFetch;
  rmSync(dirghaDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("audit sync is off by default (air-gap)", () => {
  it("sends nothing on a logged-in turn when no telemetry config exists", async () => {
    writeLogin();
    await recordAuditEntry();
    const fetchMock = stubOkFetch();
    expect(auditSyncAllowed()).toBe(false);
    await flushAuditEntries("sess-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing when telemetry is enabled but the gateway is not opted in", async () => {
    writeLogin();
    writeConfig({ enabled: true });
    await recordAuditEntry();
    const fetchMock = stubOkFetch();
    expect(auditSyncAllowed()).toBe(false);
    await flushAuditEntries("sess-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("pushAuditEntries itself refuses to send without the opt-in", async () => {
    writeLogin();
    writeConfig({ enabled: true });
    const fetchMock = stubOkFetch();
    await pushAuditEntries(
      "sess-1",
      [
        {
          id: "e1",
          ts: new Date().toISOString(),
          sessionId: "sess-1",
          kind: "tool_call",
          payload: { tool: "bash" },
          prevHash: "GENESIS",
          hash: "h",
        },
      ],
      "test-token",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing when the gateway opt-in exists but telemetry is disabled", async () => {
    writeLogin();
    writeConfig({
      enabled: false,
      auditSync: { gateways: { "https://api.dirgha.ai": true } },
    });
    await recordAuditEntry();
    const fetchMock = stubOkFetch();
    expect(auditSyncAllowed()).toBe(false);
    await flushAuditEntries("sess-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("DIRGHA_TELEMETRY=0 overrides an enabled opt-in", async () => {
    writeLogin();
    writeConfig({
      enabled: true,
      auditSync: { gateways: { "https://api.dirgha.ai": true } },
    });
    process.env.DIRGHA_TELEMETRY = "0";
    await recordAuditEntry();
    const fetchMock = stubOkFetch();
    expect(auditSyncAllowed()).toBe(false);
    await flushAuditEntries("sess-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing when opted in but not logged in", async () => {
    writeConfig({
      enabled: true,
      auditSync: { gateways: { "https://api.dirgha.ai": true } },
    });
    await recordAuditEntry();
    const fetchMock = stubOkFetch();
    expect(auditSyncAllowed()).toBe(true);
    await flushAuditEntries("sess-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("audit sync opt-in", () => {
  it("sends each turn's audit records once telemetry and the gateway are opted in", async () => {
    writeLogin("tok-123");
    writeConfig({
      enabled: true,
      auditSync: { gateways: { "https://api.dirgha.ai": true } },
    });
    await recordAuditEntry("sess-1");
    const fetchMock = stubOkFetch();
    expect(auditSyncAllowed()).toBe(true);
    await flushAuditEntries("sess-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.dirgha.ai/api/agent-sessions/sess-1/logs");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer tok-123",
    );
    const body = JSON.parse(String(init.body));
    expect(Object.keys(body).sort()).toEqual([
      "kind",
      "payload",
      "sessionId",
      "ts",
    ]);
    expect(body.kind).toBe("policy_decision");
    expect(body.sessionId).toBe("sess-1");
    expect(body.payload).toMatchObject({ tool: "bash", decision: "allow" });
  });

  it("is per gateway: opting in api.dirgha.ai does not opt in another gateway", async () => {
    writeLogin();
    writeConfig({
      enabled: true,
      auditSync: { gateways: { "https://api.dirgha.ai": true } },
    });
    process.env.DIRGHA_GATEWAY_URL = "https://gateway.example.test";
    await recordAuditEntry();
    const fetchMock = stubOkFetch();
    expect(auditSyncAllowed()).toBe(false);
    await flushAuditEntries("sess-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends to an opted-in custom gateway", async () => {
    writeLogin();
    writeConfig({
      enabled: true,
      auditSync: {
        gateways: {
          "https://api.dirgha.ai": true,
          "https://gateway.example.test": true,
        },
      },
    });
    process.env.DIRGHA_GATEWAY_URL = "https://gateway.example.test/";
    await recordAuditEntry("sess-2");
    const fetchMock = stubOkFetch();
    expect(auditSyncAllowed()).toBe(true);
    await flushAuditEntries("sess-2");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe(
      "https://gateway.example.test/api/agent-sessions/sess-2/logs",
    );
  });
});

describe("dirgha telemetry toggle controls audit sync", () => {
  it("enable opts in the current gateway and disable clears it", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await telemetrySubcommand.run(["enable"]);
    let cfg = readTelemetryConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.auditSyncGateways).toEqual({ "https://api.dirgha.ai": true });
    expect(auditSyncEnabledFor("https://api.dirgha.ai", cfg)).toBe(true);

    await telemetrySubcommand.run(["disable"]);
    cfg = readTelemetryConfig();
    expect(cfg.enabled).toBe(false);
    expect(cfg.auditSyncGateways).toEqual({});
    expect(auditSyncEnabledFor("https://api.dirgha.ai", cfg)).toBe(false);
  });

  it("enable records the opt-in for DIRGHA_GATEWAY_URL, not the default gateway", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    process.env.DIRGHA_GATEWAY_URL = "https://gateway.example.test/";
    await telemetrySubcommand.run(["enable"]);
    const cfg = readTelemetryConfig();
    expect(cfg.auditSyncGateways).toEqual({
      "https://gateway.example.test": true,
    });
    expect(auditSyncEnabledFor("https://gateway.example.test", cfg)).toBe(true);
    expect(auditSyncEnabledFor("https://api.dirgha.ai", cfg)).toBe(false);
  });

  it("status reports audit sync state", async () => {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    await telemetrySubcommand.run(["status"]);
    const off = chunks.join("").replace(/\x1b\[[0-9;]*m/g, "");
    expect(off).toContain("audit sync: off");

    chunks.length = 0;
    await telemetrySubcommand.run(["enable"]);
    chunks.length = 0;
    await telemetrySubcommand.run(["status"]);
    const on = chunks.join("").replace(/\x1b\[[0-9;]*m/g, "");
    expect(on).toContain("audit sync: ON for https://api.dirgha.ai");
  });
});
