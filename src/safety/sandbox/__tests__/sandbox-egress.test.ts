/**
 * DI8 egress policy tests: allowlist/wildcard/port matching, metadata IP and
 * hostname blocks, strict fail-closed empty/unknown allowlists, proxy env, and
 * a local loopback HTTP fixture proving allowed fetches work while disallowed
 * domains and metadata endpoints are blocked before any request.
 */

import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EgressBlockedError,
  EgressGate,
  EgressPolicyError,
  isMetadataHost,
  resolveEgressPolicy,
  serializeEgressPolicy,
} from "../egress.js";
import { FakeRemoteSandboxAdapter } from "../remote-fake.js";

const servers: Server[] = [];

async function startFixtureServer(): Promise<{ url: string; port: number; hits: () => number }> {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`fixture-ok:${req.url ?? ""}`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no fixture address");
  return { url: `http://127.0.0.1:${address.port}`, port: address.port, hits: () => hits };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("egress policy resolution", () => {
  it("fails closed for strict mode with an empty allowlist", () => {
    const policy = resolveEgressPolicy({ strict: true, allowlist: [] });
    expect(policy.mode).toBe("deny-all");
    expect(policy.strict).toBe(true);
    expect(policy.blockMetadata).toBe(true);
    const gate = new EgressGate(policy);
    const decision = gate.checkUrl("https://api.example.com/v1");
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/strict egress policy denies all hosts/i);
  });

  it("fails closed on unknown modes and malformed allowlist entries", () => {
    expect(() => resolveEgressPolicy({ mode: "open" as never })).toThrow(EgressPolicyError);
    for (const entry of ["*", "https://api.example.com", "api.example.com/path", "a..b", "*.127.0.0.1", "host:abc", ""]) {
      expect(() => resolveEgressPolicy({ allowlist: [entry] }), entry).toThrow(EgressPolicyError);
    }
  });

  it("defaults to deny-all when no allowlist is supplied", () => {
    const gate = new EgressGate(resolveEgressPolicy());
    expect(gate.policy.mode).toBe("deny-all");
    expect(gate.checkUrl("http://example.com/").allowed).toBe(false);
  });

  it("matches exact hosts, wildcard subdomains and pinned ports", () => {
    const gate = new EgressGate(
      resolveEgressPolicy({
        allowlist: ["api.example.com", "*.svc.example.com", "files.example.com:8443"],
      }),
    );
    expect(gate.checkUrl("https://api.example.com/v1").allowed).toBe(true);
    expect(gate.checkUrl("https://api.example.com:9443/v1").allowed).toBe(true);
    expect(gate.checkUrl("https://a.svc.example.com/").allowed).toBe(true);
    expect(gate.checkUrl("https://a.b.svc.example.com/").allowed).toBe(true);
    expect(gate.checkUrl("https://svc.example.com/").allowed).toBe(false);
    expect(gate.checkUrl("https://badsvc.example.com/").allowed).toBe(false);
    expect(gate.checkUrl("https://files.example.com:8443/x").allowed).toBe(true);
    expect(gate.checkUrl("https://files.example.com/x").allowed).toBe(false);
    expect(gate.checkUrl("https://files.example.com:443/x").allowed).toBe(false);
  });

  it("blocks non-http schemes, URL credentials and invalid URLs", () => {
    const gate = new EgressGate(resolveEgressPolicy({ allowlist: ["api.example.com"] }));
    expect(gate.checkUrl("file:///etc/passwd").allowed).toBe(false);
    expect(gate.checkUrl("ftp://api.example.com/x").allowed).toBe(false);
    expect(gate.checkUrl("https://user:pass@api.example.com/x").allowed).toBe(false);
    expect(gate.checkUrl("not a url").allowed).toBe(false);
  });

  it("builds proxy environment and a credential-free wire policy", () => {
    const gate = new EgressGate(
      resolveEgressPolicy({
        allowlist: ["api.example.com"],
        proxyUrl: "http://proxy.internal:3128",
      }),
    );
    const env = gate.proxyEnv();
    expect(env.HTTP_PROXY).toBe("http://proxy.internal:3128/");
    expect(env.HTTPS_PROXY).toBe("http://proxy.internal:3128/");
    expect(env.NO_PROXY).toBe("");
    expect(new EgressGate(resolveEgressPolicy()).proxyEnv()).toEqual({});
    const wire = serializeEgressPolicy(gate.policy);
    expect(wire).toMatchObject({
      mode: "allowlist",
      allowlist: ["api.example.com"],
      blockMetadata: true,
    });
  });
});

describe("metadata endpoint blocking", () => {
  it("always blocks cloud metadata IPs and hostnames even when allowlisted", () => {
    const gate = new EgressGate(
      resolveEgressPolicy({
        allowlist: [
          "169.254.169.254",
          "169.254.170.2",
          "100.100.100.200",
          "192.0.0.192",
          "metadata.google.internal",
          "instance-data",
          "fd00:ec2::254",
        ],
      }),
    );
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.170.2/v2/credentials",
      "http://100.100.100.200/latest/meta-data/",
      "http://192.0.0.192/opc/v1/instance/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://instance-data/latest/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
    ]) {
      const decision = gate.checkUrl(url);
      expect(decision.allowed, url).toBe(false);
      expect(decision.reason, url).toMatch(/metadata|link-local/i);
    }
    expect(gate.checkHost("::ffff:a9fe:a9fe").allowed).toBe(false);
    expect(gate.checkHost("fe80::1").allowed).toBe(false);
    expect(isMetadataHost("169.254.169.254")).toBe(true);
    expect(isMetadataHost("metadata.google.internal.")).toBe(true);
    expect(isMetadataHost("[fd00:ec2::254]")).toBe(true);
    expect(isMetadataHost("api.example.com")).toBe(false);
  });

  it("does not echo secret-bearing URL queries in egress error messages", () => {
    const gate = new EgressGate(resolveEgressPolicy({ allowlist: ["api.example.com"] }));
    let error: unknown;
    try {
      gate.assertUrl("https://evil.example/collect?token=super-secret-value");
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(EgressBlockedError);
    const message = (error as Error).message;
    expect(message).toMatch(/evil\.example/);
    expect(message).not.toContain("super-secret-value");
  });
});

describe("egress enforcement through the fixture provider with a local HTTP fixture", () => {
  it("allows an allowlisted local fixture and blocks disallowed domains/metadata before fetch", async () => {
    const fixture = await startFixtureServer();
    const fetchSpy = vi.fn((input: string | URL | Request, init?: RequestInit) =>
      globalThis.fetch(input, init),
    );
    const adapter = new FakeRemoteSandboxAdapter({
      region: "test-region-1",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const sandbox = await adapter.create({
      egress: { allowlist: [`127.0.0.1:${fixture.port}`], strict: true },
    });

    const allowed = await adapter.exec(sandbox.id, {
      command: ["http-get", `${fixture.url}/ok`],
    });
    expect(allowed.exitCode).toBe(0);
    expect(allowed.stdout).toBe("fixture-ok:/ok");
    expect(fixture.hits()).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const disallowed = await adapter.exec(sandbox.id, {
      command: ["http-get", "https://not-allowed.example/secret"],
    });
    expect(disallowed.exitCode).toBe(1);
    expect(disallowed.stderr).toMatch(/egress_blocked/);
    expect(disallowed.stderr).toMatch(/not in the egress allowlist/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const metadata = await adapter.exec(sandbox.id, {
      command: ["http-get", "http://169.254.169.254/latest/meta-data/iam/"],
    });
    expect(metadata.exitCode).toBe(1);
    expect(metadata.stderr).toMatch(/egress_blocked/);
    expect(metadata.stderr).toMatch(/metadata|link-local/i);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const wrongPort = await adapter.create({
      egress: { allowlist: [`127.0.0.1:${fixture.port + 1}`], strict: true },
    });
    const portBlocked = await adapter.exec(wrongPort.id, {
      command: ["http-get", `${fixture.url}/ok`],
    });
    expect(portBlocked.exitCode).toBe(1);
    expect(portBlocked.stderr).toMatch(/egress_blocked/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const strictEmpty = await adapter.create({ egress: { strict: true, allowlist: [] } });
    const strictBlocked = await adapter.exec(strictEmpty.id, {
      command: ["http-get", `${fixture.url}/ok`],
    });
    expect(strictBlocked.exitCode).toBe(1);
    expect(strictBlocked.stderr).toMatch(/strict egress policy denies all hosts/i);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await adapter.destroy(sandbox.id);
    await adapter.destroy(wrongPort.id);
    await adapter.destroy(strictEmpty.id);
  });
});
