import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TelemetryEvent } from "../telemetry.js";
import { createTelemetry } from "../telemetry.js";

const dirghaDir = join(homedir(), ".dirgha");
const configFile = join(dirghaDir, "config.json");
const idFile = join(dirghaDir, "telemetry-id");

function writeConfig(telemetry: Record<string, unknown>, sessionId?: string): void {
  mkdirSync(dirghaDir, { recursive: true });
  writeFileSync(configFile, JSON.stringify({ telemetry }), "utf8");
  if (sessionId) writeFileSync(idFile, sessionId, "utf8");
}

function enabledConfig(endpoint = "https://collector.example.test/events"): void {
  writeConfig({ enabled: true, endpoint }, "anon-session-123");
}

function stubOkFetch() {
  const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function bodyOf(fetchMock: ReturnType<typeof stubOkFetch>, call = 0): any {
  const init = (fetchMock.mock.calls[call] as any[])[1];
  return JSON.parse(init.body as string);
}

const savedEnv = {
  DIRGHA_TELEMETRY: process.env.DIRGHA_TELEMETRY,
  DIRGHA_ALLOW_PRIVATE_FETCH: process.env.DIRGHA_ALLOW_PRIVATE_FETCH,
};
const savedFetch = globalThis.fetch;

beforeEach(() => {
  rmSync(dirghaDir, { recursive: true, force: true });
  delete process.env.DIRGHA_TELEMETRY;
  delete process.env.DIRGHA_ALLOW_PRIVATE_FETCH;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  globalThis.fetch = savedFetch;
  rmSync(dirghaDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("telemetry wrapper", () => {
  it("is a no-op when disabled even if config is enabled", async () => {
    enabledConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    const t = createTelemetry({ enabled: false });
    await expect(t.record({ command: "test", success: true })).resolves.toBeUndefined();
    await expect(
      t.record({ command: "test", success: false, errorReason: "mock" }),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("delegates enabled records to the single five-field sender shape", async () => {
    enabledConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    const t = createTelemetry({
      enabled: true,
      endpoint: "https://telemetry.dirgha.ai/events",
      anonId: "legacy-anon",
      timeoutMs: 100,
    });

    const event: TelemetryEvent = {
      command: "doctor",
      model: "secret-model-name",
      durationMs: 1234,
      success: true,
    };
    await expect(t.record(event)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url] = fetchMock.mock.calls[0] as any[];
    expect(url).toBe("https://collector.example.test/events");

    const body = bodyOf(fetchMock);
    expect(Object.keys(body).sort()).toEqual([
      "api_key",
      "distinct_id",
      "event",
      "properties",
      "timestamp",
    ]);
    expect(body.event).toBe("cli_command");
    expect(Object.keys(body.properties).sort()).toEqual([
      "command",
      "node",
      "os",
      "version",
    ]);
    expect(body.properties.command).toBe("doctor");
    expect(body.properties.version).toMatch(/^\d+\.\d+\.\d+/);

    const raw = JSON.stringify(body);
    expect(raw).not.toContain("secret-model-name");
    expect(raw).not.toContain("1234");
    expect(raw).not.toContain("legacy-anon");
    for (const forbidden of ["model", "durationMs", "errorReason", "anonId", "ts"]) {
      expect(Object.prototype.hasOwnProperty.call(body, forbidden)).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(body.properties, forbidden)).toBe(
        false,
      );
    }
  });

  it("maps failed records to cli_error without leaking error messages", async () => {
    enabledConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    const t = createTelemetry({ enabled: true });

    await expect(
      t.record({
        command: "ask",
        success: false,
        errorReason: "Timeout Error: secret prompt text",
        model: "secret-model",
        durationMs: 99,
      }),
    ).resolves.toBeUndefined();

    const body = bodyOf(fetchMock);
    expect(body.event).toBe("cli_error");
    expect(Object.keys(body.properties).sort()).toEqual([
      "command",
      "error_class",
      "node",
      "os",
      "version",
    ]);
    expect(body.properties.error_class).toBe("Error");
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("secret");
    expect(raw).not.toContain("Timeout Error");
  });

  it("does not send when the sender config is disabled", async () => {
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    const t = createTelemetry({ enabled: true });
    await expect(t.record({ command: "doctor", success: true })).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not throw when the endpoint is unreachable", async () => {
    enabledConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const t = createTelemetry({ enabled: true });
    await expect(t.record({ command: "test", success: true })).resolves.toBeUndefined();
  });

  it("multiple records do not interfere with each other", async () => {
    enabledConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    const t = createTelemetry({ enabled: true });
    await Promise.all([
      t.record({ command: "a", success: true }),
      t.record({ command: "b", success: false }),
      t.record({ command: "c", success: true, model: "secret-model" }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i++) {
      const body = bodyOf(fetchMock, i);
      expect(Object.keys(body).sort()).toEqual([
        "api_key",
        "distinct_id",
        "event",
        "properties",
        "timestamp",
      ]);
      expect(JSON.stringify(body)).not.toContain("secret-model");
    }
  });
});
