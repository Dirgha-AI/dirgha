/**
 * Loopback-only and request-boundary enforcement for the control plane:
 * default bind on 127.0.0.1 only; CORS headers only for the configured origin
 * (no reflection of look-alikes, null or *; missing Host/Origin rejection is
 * recorded as `todo`, SANC-423); every registered mutating route answers 401
 * without a credential except a named public allowlist, rejects forged,
 * malformed and revoked bearer tokens, and binds valid tokens to workspace and
 * role while cookie sessions must carry the CSRF double-submit.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { registerDesktopEvidenceRoutes } from "../src/desktop-evidence/routes.ts";
import { registerDiscoveryRoutes } from "../src/discovery/routes.ts";
import { EventBus } from "../src/events/bus.ts";
import type { AppContext } from "../src/http/context.ts";
import { Router } from "../src/http/router.ts";
import { registerRoutes } from "../src/routes.ts";
import { startServer } from "../src/server.ts";
import { createWorkspace, mintTokenOrFail, registerUser, type AuthSession, type WorkspaceDto } from "./auth-helpers.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const ALLOWED_ORIGIN = "https://console.example.test";

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function header(response: RawResponse, name: string): string | undefined {
  const value = response.headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(", ") : value;
}

function rawHttp(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { connection: "close", ...headers } }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.setTimeout(5_000, () => req.destroy(new Error("raw request timed out")));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function probeConnect(port: number, host: string): Promise<{ connected: boolean; code?: string }> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = (result: { connected: boolean; code?: string }): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(1_500, () => finish({ connected: false, code: "ETIMEDOUT" }));
    socket.once("connect", () => finish({ connected: true }));
    socket.once("error", (error: NodeJS.ErrnoException) => finish({ connected: false, code: error.code }));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

function externalIpv4Addresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
}

/** Linux TCP listeners for one port from /proc/net/tcp{,6} (empty elsewhere). */
function procListeners(port: number): Array<{ family: "ipv4" | "ipv6"; address: string }> {
  const entries: Array<{ family: "ipv4" | "ipv6"; address: string }> = [];
  for (const [path, family] of [
    ["/proc/net/tcp", "ipv4"],
    ["/proc/net/tcp6", "ipv6"],
  ] as const) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n").slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 4 || columns[3] !== "0A") continue; // 0A = TCP_LISTEN
      const [address, portHex] = (columns[1] ?? "").split(":");
      if (Number.parseInt(portHex ?? "", 16) === port) entries.push({ family, address: address ?? "" });
    }
  }
  return entries;
}

const LOOPBACK_HEX = new Set(["0100007F", "00000000000000000000000001000000"]); // 127.0.0.1, ::1
const WILDCARD_HEX = new Set(["00000000", "00000000000000000000000000000000"]);

interface MutatingRoute {
  method: string;
  pattern: string;
}

/** Every mutating route the real app registers, including the extra slices. */
function registeredMutatingRoutes(): MutatingRoute[] {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-mutating-routes-"));
  const config: AppConfig = { ...loadConfig({} as NodeJS.ProcessEnv), dbPath: join(dir, "routes.sqlite") };
  const repo = new Repository(config.dbPath);
  const router = new Router();
  try {
    const ctx: AppContext = { config, repo, events: new EventBus(), router, now: () => new Date() };
    registerRoutes(router, ctx);
    registerDesktopEvidenceRoutes(router, ctx);
    registerDiscoveryRoutes(router, ctx);
    return router
      .list()
      .filter((route) => ["POST", "PUT", "PATCH", "DELETE"].includes(route.method))
      .map((route) => ({ method: route.method, pattern: route.pattern }));
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Mutating routes public by design; status is what an unauthenticated dummy request must get. */
const PUBLIC_MUTATING: Record<string, { reason: string; status: number }> = {
  "POST /api/v1/auth/register": { reason: "account bootstrap; rate-limited", status: 400 },
  "POST /api/v1/auth/login": { reason: "password login; lockout-protected", status: 400 },
  "POST /api/v1/auth/webauthn/login/options": { reason: "passkey sign-in challenge; env-gated WebAuthn config", status: 503 },
  "POST /api/v1/auth/webauthn/login/verify": { reason: "passkey sign-in assertion; env-gated WebAuthn config", status: 503 },
  "POST /api/v1/auth/accept-invite": { reason: "invite token is the credential", status: 400 },
  "POST /api/v1/pairing/redeem": { reason: "single-use pairing code is the credential", status: 400 },
  "POST /api/contact": { reason: "public contact form; rate-limited", status: 400 },
  "POST /api/v1/leads": { reason: "public lead capture; rate-limited", status: 400 },
  "POST /api/v1/leads/confirm": { reason: "signed confirmation token is the credential", status: 400 },
  "PATCH /api/v1/leads/preferences": { reason: "signed preference token is the credential", status: 400 },
  "POST /api/v1/leads/unsubscribe": { reason: "signed unsubscribe token is the credential", status: 400 },
  "POST /api/v1/billing/webhooks/stripe": { reason: "provider webhook; HMAC verified", status: 503 },
  "POST /api/v1/billing/webhooks/razorpay": { reason: "provider webhook; HMAC verified", status: 503 },
  "POST /api/v1/billing/webhooks/mock": { reason: "mock webhook only when explicitly enabled", status: 503 },
  "POST /api/v1/pilot/intake": { reason: "public pilot intake; workspace-scoped, rate-limited", status: 503 },
  "POST /scim/v2/Users": { reason: "SCIM provisioning; env-gated bearer token", status: 503 },
  "PATCH /scim/v2/Users/:id": { reason: "SCIM provisioning; env-gated bearer token", status: 503 },
  "POST /scim/v2/Groups": { reason: "SCIM provisioning; env-gated bearer token", status: 503 },
  "PATCH /scim/v2/Groups/:id": { reason: "SCIM provisioning; env-gated bearer token", status: 503 },
  "POST /api/auth/backchannel/oidc": { reason: "OIDC back-channel logout; logout token verified", status: 404 },
  "POST /api/auth/saml/acs": { reason: "SAML assertion consumer; signed assertion verified", status: 404 },
  "POST /api/v1/automations/:aid/hook": { reason: "automation webhook; per-automation hook token", status: 404 },
  "POST /api/v1/connectors/:provider/events/:tid": { reason: "connector trigger; per-trigger secret", status: 404 },
};

describe("loopback-only bind", () => {
  it("defaults to 127.0.0.1:4100 and the documented single CORS origin", () => {
    const defaults = loadConfig({} as NodeJS.ProcessEnv);
    assert.equal(defaults.host, "127.0.0.1");
    assert.equal(defaults.port, 4100);
    assert.equal(defaults.corsOrigin, "http://localhost:5173");
    assert.equal(loadConfig({ HOST: "   " } as NodeJS.ProcessEnv).host, "127.0.0.1", "blank HOST must stay loopback");
    assert.equal(loadConfig({ CORS_ORIGIN: ALLOWED_ORIGIN } as NodeJS.ProcessEnv).corsOrigin, ALLOWED_ORIGIN);
    assert.equal(loadConfig({ CORS_ORIGIN: "   " } as NodeJS.ProcessEnv).corsOrigin, "http://localhost:5173");
  });

  it("listens on 127.0.0.1 only and refuses non-loopback interfaces", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-bind-"));
    const port = await freePort();
    const config = loadConfig({ PORT: String(port), DIRGHA_DB_PATH: join(dir, "bind.sqlite") } as NodeJS.ProcessEnv);
    assert.equal(config.host, "127.0.0.1");
    const running = await startServer(config);
    try {
      assert.equal(running.url, `http://127.0.0.1:${port}`);
      assert.equal((await fetch(`${running.url}/api/v1/health`)).status, 200);
      assert.equal((await probeConnect(port, "127.0.0.1")).connected, true, "loopback listener must accept connections");
      for (const address of externalIpv4Addresses()) {
        const probe = await probeConnect(port, address);
        assert.equal(probe.connected, false, `must not answer on non-loopback ${address} (${probe.code ?? "connected"})`);
      }
      assert.equal((await probeConnect(port, "::1")).connected, false, "IPv4 loopback listener must not answer on ::1");
      if (existsSync("/proc/net/tcp")) {
        const listeners = procListeners(port);
        assert.ok(listeners.length >= 1, "expected the loopback listener in /proc/net/tcp");
        for (const listener of listeners) {
          assert.ok(LOOPBACK_HEX.has(listener.address), `unexpected listener ${listener.address} (${listener.family})`);
          assert.ok(!WILDCARD_HEX.has(listener.address), "a wildcard listener must never be opened");
        }
      }
    } finally {
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Host/Origin allowlist", () => {
  let server: TestServer;
  let owner: AuthSession;
  let port: number;

  before(async () => {
    server = await startTestServer({ corsOrigin: ALLOWED_ORIGIN });
    port = Number(new URL(server.baseUrl).port);
    owner = await registerUser(server, "allowlist-owner@example.test", { name: "Allowlist Owner" });
  });

  after(async () => {
    await server.close();
  });

  it("echoes CORS headers only for the configured origin and never reflects others", async () => {
    const allowed = await rawHttp(port, "GET", "/api/v1/health", { Origin: ALLOWED_ORIGIN });
    assert.equal(allowed.status, 200);
    assert.equal(header(allowed, "access-control-allow-origin"), ALLOWED_ORIGIN);
    assert.equal(header(allowed, "access-control-allow-credentials"), "true");
    assert.match(header(allowed, "vary") ?? "", /\borigin\b/i);
    assert.equal(header(allowed, "x-content-type-options"), "nosniff");
    assert.equal(header(allowed, "x-frame-options"), "DENY");

    const disallowed = [
      "http://evil.example", "https://console.example.test.evil.example", "https://evil-console.example.test",
      "http://console.example.test", "https://console.example.test:8443", "https://console.example.test/", "null", "*",
    ];
    for (const origin of disallowed) {
      const response = await rawHttp(port, "GET", "/api/v1/health", { Origin: origin });
      assert.equal(response.status, 200, `request from ${origin} must still be answered`);
      for (const name of [
        "access-control-allow-origin",
        "access-control-allow-credentials",
        "access-control-allow-methods",
        "access-control-allow-headers",
      ]) {
        assert.equal(header(response, name), undefined, `${origin} must not receive ${name}`);
      }
      assert.doesNotMatch(header(response, "vary") ?? "", /\borigin\b/i);
    }
    assert.equal(header(await rawHttp(port, "GET", "/api/v1/health"), "access-control-allow-origin"), undefined);
  });

  it("answers preflight with CORS headers only for the configured origin", async () => {
    const allowed = await rawHttp(port, "OPTIONS", "/api/v1/workspaces", {
      Origin: ALLOWED_ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type, authorization, x-dirgha-csrf",
    });
    assert.equal(allowed.status, 204);
    assert.equal(header(allowed, "access-control-allow-origin"), ALLOWED_ORIGIN);
    assert.equal(header(allowed, "access-control-allow-credentials"), "true");
    assert.equal(header(allowed, "access-control-allow-methods"), "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    assert.equal(
      header(allowed, "access-control-allow-headers"),
      "content-type, authorization, x-dirgha-csrf, x-github-token, last-event-id, idempotency-key",
    );
    const disallowed = await rawHttp(port, "OPTIONS", "/api/v1/workspaces", {
      Origin: "http://evil.example",
      "Access-Control-Request-Method": "POST",
    });
    assert.equal(disallowed.status, 204);
    assert.equal(header(disallowed, "access-control-allow-origin"), undefined);
    assert.equal(header(disallowed, "access-control-allow-methods"), undefined);
  });

  it("does not let a hostile Host and Origin bypass authentication on a mutation", async () => {
    const response = await rawHttp(
      port,
      "POST",
      "/api/v1/workspaces",
      { Host: "evil.example", Origin: "http://evil.example", "content-type": "application/json" },
      JSON.stringify({ name: "Hostile origin" }),
    );
    assert.equal(response.status, 401);
    assert.equal((JSON.parse(response.body) as { error?: { code?: string } }).error?.code, "unauthenticated");
    assert.equal(header(response, "access-control-allow-origin"), undefined);
  });

  it(
    "rejects a request whose Host header is outside the loopback allowlist",
    {
      todo:
        "Host allowlist is not implemented yet: Host: evil.example currently answers 200 (SANC-423 gap). " +
        "The request handler should refuse untrusted Host values with 403 before routing.",
    },
    async () => {
      assert.equal((await rawHttp(port, "GET", "/api/v1/health", { Host: "evil.example" })).status, 403);
    },
  );

  it(
    "rejects a mutating request from an origin outside the allowlist even with a valid session",
    {
      todo:
        "Origin rejection is not implemented yet: a disallowed Origin only loses CORS headers and the mutation " +
        "still runs (SANC-423 gap). SameSite=Lax + CSRF mitigate browsers, but the allowlist is not enforced.",
    },
    async () => {
      const response = await rawHttp(
        port,
        "POST",
        "/api/v1/workspaces",
        {
          Origin: "http://evil.example",
          cookie: owner.cookie,
          "x-dirgha-csrf": owner.csrfToken,
          "content-type": "application/json",
        },
        JSON.stringify({ name: "Cross-origin workspace" }),
      );
      assert.equal(response.status, 403);
    },
  );
});

describe("bearer token required on mutating routes", () => {
  let server: TestServer;
  let owner: AuthSession;
  let workspaceA: WorkspaceDto;
  let workspaceB: WorkspaceDto;
  let adminToken: { token: string; tokenRecord: { id: string } };
  let viewerToken: { token: string; tokenRecord: { id: string } };
  let workspaceBToken: { token: string; tokenRecord: { id: string } };

  before(async () => {
    server = await startTestServer();
    owner = await registerUser(server, "bearer-owner@example.test", { name: "Bearer Owner" });
    workspaceA = await createWorkspace(server, owner, "Bearer Workspace A");
    workspaceB = await createWorkspace(server, owner, "Bearer Workspace B");
    adminToken = await mintTokenOrFail(server, owner, workspaceA.id, "admin token", "admin");
    viewerToken = await mintTokenOrFail(server, owner, workspaceA.id, "viewer token", "viewer");
    workspaceBToken = await mintTokenOrFail(server, owner, workspaceB.id, "workspace B admin", "admin");
  });

  after(async () => {
    await server.close();
  });

  it("rejects every mutating route without a credential except the named public endpoints", async () => {
    const routes = registeredMutatingRoutes();
    assert.ok(routes.length > 150, `expected the real mutating route table, saw ${routes.length} routes`);
    const registered = new Set(routes.map((route) => `${route.method} ${route.pattern}`));
    for (const key of Object.keys(PUBLIC_MUTATING)) {
      assert.ok(registered.has(key), `PUBLIC_MUTATING names a route that is not registered: ${key}`);
    }
    for (const route of routes) {
      const key = `${route.method} ${route.pattern}`;
      // Only whole `:param` segments are placeholders; `/v1/receipts:append`
      // carries a literal colon suffix that is part of the path.
      const path = route.pattern
        .split("/")
        .map((segment) => (segment.startsWith(":") ? "dummy" : segment))
        .join("/");
      const response = await api<{ error?: { code?: string } }>(server.baseUrl, route.method, path, {
        body: route.method === "DELETE" ? undefined : {},
      });
      const publicEntry = PUBLIC_MUTATING[key];
      if (publicEntry) {
        assert.equal(
          response.status,
          publicEntry.status,
          `${key} is public by design (${publicEntry.reason}); expected ${publicEntry.status}, saw ${response.status}`,
        );
        assert.notEqual(response.body?.error?.code, "unauthenticated", `${key} must not require a session`);
      } else {
        assert.equal(response.status, 401, `${key} must require a credential, saw ${response.status}`);
        assert.equal(response.body?.error?.code, "unauthenticated", `${key} must answer unauthenticated`);
      }
    }
  });

  it("rejects forged, malformed and revoked bearer tokens on mutations", async () => {
    const body = { workspaceId: workspaceA.id, name: "token via rejected credential" };
    assert.equal(
      (await api(server.baseUrl, "POST", "/api/v1/tokens", { token: "drg_forged_token_not_in_the_database", body })).status,
      401,
    );
    const tampered = `${adminToken.token.slice(0, -1)}${adminToken.token.endsWith("a") ? "b" : "a"}`;
    assert.equal((await api(server.baseUrl, "POST", "/api/v1/tokens", { token: tampered, body })).status, 401);
    assert.equal(
      (await api(server.baseUrl, "POST", "/api/v1/tokens", { headers: { authorization: "Basic dXNlcjpwYXNz" }, body })).status,
      401,
    );
    assert.equal(
      (await api(server.baseUrl, "POST", "/api/v1/tokens", { headers: { authorization: "Bearer" }, body })).status,
      401,
    );
    const disposable = await mintTokenOrFail(server, owner, workspaceA.id, "disposable viewer", "viewer");
    const revoked = await api(
      server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${workspaceA.id}/tokens/${disposable.tokenRecord.id}`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(revoked.status, 204);
    assert.equal(
      (
        await api(server.baseUrl, "POST", "/api/v1/policies", {
          token: disposable.token,
          body: { workspaceId: workspaceA.id, name: "Revoked token policy", starterKey: "developer-safe" },
        })
      ).status,
      401,
    );
  });

  it("accepts a valid bearer token on mutations and binds it to its workspace and role", async () => {
    const minted = await api<{ token: string }>(server.baseUrl, "POST", "/api/v1/tokens", {
      token: adminToken.token,
      body: { workspaceId: workspaceA.id, name: "minted via bearer" },
    });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    assert.match(minted.body.token, /^drg_/);
    assert.equal(
      (
        await api(server.baseUrl, "POST", "/api/v1/policies", {
          token: adminToken.token,
          body: { workspaceId: workspaceA.id, name: "Bearer policy", starterKey: "developer-safe" },
        })
      ).status,
      201,
    );
    assert.equal(
      (await api(server.baseUrl, "POST", "/api/v1/workspaces", { token: adminToken.token, body: { name: "Via bearer" } }))
        .status,
      201,
    );
    const viewerDenied = await api<{ error?: { code?: string } }>(server.baseUrl, "POST", "/api/v1/policies", {
      token: viewerToken.token,
      body: { workspaceId: workspaceA.id, name: "Viewer policy", starterKey: "developer-safe" },
    });
    assert.equal(viewerDenied.status, 403);
    assert.equal(viewerDenied.body.error?.code, "forbidden");
    const crossWorkspace = await api<{ error?: { code?: string; message?: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/tokens",
      { token: workspaceBToken.token, body: { workspaceId: workspaceA.id, name: "Cross-workspace token" } },
    );
    assert.equal(crossWorkspace.status, 403);
    assert.equal(crossWorkspace.body.error?.code, "forbidden");
    assert.match(crossWorkspace.body.error?.message ?? "", /bound to another workspace/);
  });

  it("requires the CSRF double-submit for cookie-session mutations while bearer callers are exempt", async () => {
    const noCsrf = await api<{ error?: { message?: string } }>(server.baseUrl, "POST", "/api/v1/workspaces", {
      cookie: owner.cookie,
      body: { name: "Cookie without CSRF" },
    });
    assert.equal(noCsrf.status, 403);
    assert.match(noCsrf.body.error?.message ?? "", /CSRF/);
    const wrongCsrf = await api<{ error?: { message?: string } }>(server.baseUrl, "POST", "/api/v1/workspaces", {
      cookie: owner.cookie,
      csrf: "not-the-session-csrf-token",
      body: { name: "Cookie with wrong CSRF" },
    });
    assert.equal(wrongCsrf.status, 403);
    assert.match(wrongCsrf.body.error?.message ?? "", /CSRF/);
    assert.equal(
      (await api(server.baseUrl, "POST", "/api/v1/workspaces", { cookie: owner.cookie, csrf: owner.csrfToken, body: { name: "Cookie with CSRF" } })).status,
      201,
    );
    assert.equal(
      (await api(server.baseUrl, "POST", "/api/v1/workspaces", { token: adminToken.token, body: { name: "Bearer no CSRF" } })).status,
      201,
      "a bearer token is not an ambient credential and needs no CSRF echo",
    );
  });
});
