import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { sendEvent, trackCommand, trackError, __test } from "../sender.js";

const home = homedir();
const dirghaDir = join(home, ".dirgha");
const configFile = join(dirghaDir, "config.json");
const idFile = join(dirghaDir, "telemetry-id");

function writeConfig(telemetry: Record<string, unknown>, sessionId?: string): void {
  mkdirSync(dirghaDir, { recursive: true });
  writeFileSync(configFile, JSON.stringify({ telemetry }), "utf8");
  if (sessionId) writeFileSync(idFile, sessionId, "utf8");
}

function resetConfig(): void {
  rmSync(dirghaDir, { recursive: true, force: true });
}

function enableConfig(endpoint?: string): void {
  writeConfig(
    endpoint === undefined
      ? { enabled: true }
      : { enabled: true, endpoint },
    "anon-session-123",
  );
}

function stubOkFetch() {
  const fetchMock = vi.fn(
    async () => new Response("ok", { status: 200 }),
  );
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
  resetConfig();
  delete process.env.DIRGHA_TELEMETRY;
  delete process.env.DIRGHA_ALLOW_PRIVATE_FETCH;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  globalThis.fetch = savedFetch;
  resetConfig();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("telemetry sender gating", () => {
  it("returns false and never fetches when disabled by default", async () => {
    const fetchMock = stubOkFetch();
    await expect(
      sendEvent({
        event: "cli_command",
        command: "doctor",
        version: "1.2.3",
        os: "linux",
        node: "v22",
      }),
    ).resolves.toBe(false);
    await expect(trackCommand("doctor", "1.2.3")).resolves.toBe(false);
    await expect(trackError("TypeError", "doctor", "1.2.3")).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects unknown event names without a request", async () => {
    enableConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    await expect(
      sendEvent({
        event: "prompt_submitted",
        command: "ask",
        version: "1.2.3",
        os: "linux",
        node: "v22",
      }),
    ).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns false when enabled but no session id exists", async () => {
    writeConfig({ enabled: true });
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    await expect(trackCommand("doctor", "1.2.3")).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["0", "false", "off", "OFF", " False "])(
    "DIRGHA_TELEMETRY=%j overrides an enabled config and skips fetch",
    async (value) => {
      enableConfig();
      process.env.DIRGHA_TELEMETRY = value;
      const fetchMock = stubOkFetch();
      await expect(trackCommand("doctor", "1.2.3")).resolves.toBe(false);
      await expect(trackError("TypeError", "doctor", "1.2.3")).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("DIRGHA_TELEMETRY=1 alone does not opt in", async () => {
    process.env.DIRGHA_TELEMETRY = "1";
    const fetchMock = stubOkFetch();
    await expect(trackCommand("doctor", "1.2.3")).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is fire-and-forget when the request fails", async () => {
    enableConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    await expect(trackCommand("doctor", "1.2.3")).resolves.toBe(false);
  });
});

describe("telemetry sender envelope", () => {
  it("sends exactly the five top-level fields and cli_command properties", async () => {
    enableConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();

    await expect(trackCommand("doctor", "1.2.3")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as any[];
    expect(url).toBe("https://t.dirgha.ai/v1/cli");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.headers["Content-Type"]).toBe("application/json");

    const body = bodyOf(fetchMock);
    expect(Object.keys(body).sort()).toEqual([
      "api_key",
      "distinct_id",
      "event",
      "properties",
      "timestamp",
    ]);
    expect(body.api_key).toBe(__test.POSTHOG_PUBLIC_KEY);
    expect(body.event).toBe("cli_command");
    expect(body.distinct_id).toMatch(/^[0-9a-f]{16}$/);
    expect(body.distinct_id).toBe(__test.distinctId("anon-session-123"));
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    expect(body.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(Object.keys(body.properties).sort()).toEqual([
      "command",
      "node",
      "os",
      "version",
    ]);
    expect(body.properties.version).toBe("1.2.3");
    const expectedOs =
      platform() === "win32" ? "win" : platform() === "darwin" ? "macos" : "linux";
    expect(body.properties.os).toBe(expectedOs);
    expect(body.properties.node).toMatch(/^v\d+$/);
    expect(body.properties.command).toBe("doctor");

    const raw = JSON.stringify(body);
    for (const forbidden of [
      "model",
      "duration",
      "prompt",
      "argv",
      "path",
      "errorReason",
      "anonId",
    ]) {
      expect(raw).not.toContain(forbidden);
    }
  });

  it("sends cli_error with error_class and optional command", async () => {
    enableConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();

    await expect(trackError("TypeError", "ask", "1.2.3")).resolves.toBe(true);
    const body = bodyOf(fetchMock);
    expect(Object.keys(body).sort()).toEqual([
      "api_key",
      "distinct_id",
      "event",
      "properties",
      "timestamp",
    ]);
    expect(body.event).toBe("cli_error");
    expect(Object.keys(body.properties).sort()).toEqual([
      "command",
      "error_class",
      "node",
      "os",
      "version",
    ]);
    expect(body.properties.command).toBe("ask");
    expect(body.properties.error_class).toBe("TypeError");

    await expect(
      sendEvent({
        event: "cli_error",
        version: "1.2.3",
        os: "linux",
        node: "v22",
        error_class: "AbortError",
      }),
    ).resolves.toBe(true);
    const second = bodyOf(fetchMock, 1);
    expect(Object.keys(second.properties).sort()).toEqual([
      "error_class",
      "node",
      "os",
      "version",
    ]);
    expect(second.properties.error_class).toBe("AbortError");
  });

  it("respects a configured endpoint override", async () => {
    enableConfig("https://collector.example.test/events");
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    await expect(trackCommand("doctor", "1.2.3")).resolves.toBe(true);
    expect((fetchMock.mock.calls[0] as any[])[0]).toBe(
      "https://collector.example.test/events",
    );
  });

  it("falls back to the documented default for an invalid endpoint", async () => {
    enableConfig("ftp://not-http.example/events");
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const fetchMock = stubOkFetch();
    await expect(trackCommand("doctor", "1.2.3")).resolves.toBe(true);
    const url = (fetchMock.mock.calls[0] as any[])[0];
    expect(url).toBe("https://t.dirgha.ai/v1/cli");
    expect(String(url)).not.toContain("posthog");
  });
});

describe("telemetry sender sanitisation", () => {
  beforeEach(() => {
    enableConfig();
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
  });

  it("sanitises command to a safe token or other", async () => {
    const fetchMock = stubOkFetch();
    await expect(trackCommand("ask --token=secret", "1.2.3")).resolves.toBe(true);
    const body = bodyOf(fetchMock);
    expect(body.properties.command).toBe("other");
    expect(JSON.stringify(body)).not.toContain("secret");
    expect(JSON.stringify(body)).not.toContain("token");

    await expect(trackCommand("  Doctor  ", "1.2.3")).resolves.toBe(true);
    expect(bodyOf(fetchMock, 1).properties.command).toBe("doctor");
  });

  it("sanitises error_class to a safe identifier or Error", async () => {
    const fetchMock = stubOkFetch();
    await expect(trackError("Type Error\nboom", "ask", "1.2.3")).resolves.toBe(true);
    expect(bodyOf(fetchMock).properties.error_class).toBe("Error");

    await expect(trackError("Bad:Class", "ask", "1.2.3")).resolves.toBe(true);
    expect(bodyOf(fetchMock, 1).properties.error_class).toBe("Error");
  });

  it("sanitises version to semver-ish or unknown", async () => {
    const fetchMock = stubOkFetch();
    await expect(trackCommand("doctor", "not-a-version")).resolves.toBe(true);
    expect(bodyOf(fetchMock).properties.version).toBe("unknown");

    await expect(trackCommand("doctor", "1.2.3-beta.1")).resolves.toBe(true);
    expect(bodyOf(fetchMock, 1).properties.version).toBe("1.2.3-beta.1");
  });

  it("buckets os and truncates node to the major version", async () => {
    const fetchMock = stubOkFetch();
    await expect(
      sendEvent({
        event: "cli_command",
        command: "doctor",
        version: "1.2.3",
        os: "plan9",
        node: "v22.14.0",
      }),
    ).resolves.toBe(true);
    expect(bodyOf(fetchMock).properties.os).toBe("other");
    expect(bodyOf(fetchMock).properties.node).toBe("v22");

    await expect(
      sendEvent({
        event: "cli_command",
        command: "doctor",
        version: "1.2.3",
        os: "darwin",
        node: "garbage",
      }),
    ).resolves.toBe(true);
    expect(bodyOf(fetchMock, 1).properties.os).toBe("macos");
    expect(bodyOf(fetchMock, 1).properties.node).toBe("unknown");
  });
});
