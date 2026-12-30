/**
 * Default-deny auth middleware: every route requires a credential unless it is
 * declared public/webhook in the typed contract or is self-authenticated.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ROUTE_DECLARATIONS } from "../src/http/contract.ts";
import { routeAuthMode, SELF_AUTHENTICATED_PREFIXES } from "../src/http/auth-policy.ts";
import { liveRouteTable } from "../src/http/contract-cli.ts";
import { api, startTestServer } from "./support.ts";
import { createWorkspace, mintTokenOrFail, registerUser } from "./auth-helpers.ts";
import type { AuthSession } from "./auth-helpers.ts";

describe("default-deny route classification", () => {
  it("requires identity for undeclared routes and exempts only declared public, webhook and self-authenticated routes", () => {
    assert.equal(routeAuthMode("GET", "/api/v1/health"), "exempt");
    assert.equal(routeAuthMode("GET", "/api/v1/openapi.json"), "exempt");
    assert.equal(routeAuthMode("POST", "/api/v1/billing/webhooks/stripe"), "exempt");
    assert.equal(routeAuthMode("POST", "/scim/v2/Users"), "exempt");
    assert.equal(routeAuthMode("GET", "/api/v1/approvals"), "identity-required");
    assert.equal(routeAuthMode("GET", "/api/v1/a-route-someone-forgot-to-declare"), "identity-required");

    for (const [key, declaration] of Object.entries(ROUTE_DECLARATIONS)) {
      const [method, pattern] = [key.slice(0, key.indexOf(" ")), key.slice(key.indexOf(" ") + 1)];
      const expected = declaration.auth === "public" || declaration.auth === "webhook" ? "exempt" : "identity-required";
      assert.equal(routeAuthMode(method, pattern), expected, key);
    }

    const routes = liveRouteTable();
    const registered = new Set(routes.map((route) => `${route.method} ${route.pattern}`));
    for (const [key, declaration] of Object.entries(ROUTE_DECLARATIONS)) {
      if (declaration.auth === "public" || declaration.auth === "webhook") {
        assert.ok(registered.has(key), `public/webhook declaration names an unregistered route: ${key}`);
      }
    }
    const required = routes.filter((route) => routeAuthMode(route.method, route.pattern) === "identity-required");
    assert.ok(required.length > 200, `most of the ${routes.length}-route table must require identity, got ${required.length}`);
    for (const route of routes) {
      assert.ok(["exempt", "identity-required"].includes(routeAuthMode(route.method, route.pattern)));
    }
    assert.ok(SELF_AUTHENTICATED_PREFIXES.includes("/scim/v2/"));
  });
});

describe("default-deny HTTP behaviour", () => {
  async function withServer(run: (server: Awaited<ReturnType<typeof startTestServer>>) => Promise<void>): Promise<void> {
    const server = await startTestServer();
    try {
      await run(server);
    } finally {
      await server.close();
    }
  }

  it("rejects protected routes without a credential and keeps public probes reachable", async () => {
    await withServer(async (server) => {
      for (const path of ["/api/v1/approvals", "/api/v1/auth/me", "/api/v1/workspaces"]) {
        const denied = await api<{ error: { code: string } }>(server.baseUrl, "GET", path);
        assert.equal(denied.status, 401, path);
        assert.equal(denied.body.error.code, "unauthenticated", path);
      }
      const forged = await api(server.baseUrl, "GET", "/api/v1/auth/me", { cookie: "dirgha_session=not-a-session" });
      assert.equal(forged.status, 401);
      const anonymous = await api(server.baseUrl, "POST", "/api/v1/tokens", { body: { workspaceId: "x", name: "y" } });
      assert.equal(anonymous.status, 401, "writes are denied before body validation");

      for (const path of ["/api/v1/health", "/api/v1/openapi.json", "/api/v1/discovery", "/api/v1/observability/slo"]) {
        const open = await api(server.baseUrl, "GET", path);
        assert.equal(open.status, 200, path);
      }
      const share = await api(server.baseUrl, "GET", "/api/v1/share/not-a-real-share-token");
      assert.notEqual(share.status, 401, "share links are public reads");
      const workspaceSlo = await api(server.baseUrl, "GET", "/api/v1/observability/slo?workspaceId=wsp_x");
      assert.equal(workspaceSlo.status, 401, "workspace-scoped observability still needs identity");
    });
  });

  it("admits a valid session or bearer token and still requires route roles", async () => {
    await withServer(async (server) => {
      const session: AuthSession = await registerUser(server, "deny-default@example.com");
      const me = await api<{ user: { email: string } }>(server.baseUrl, "GET", "/api/v1/auth/me", {
        cookie: session.cookie,
      });
      assert.equal(me.status, 200);
      assert.equal(me.body.user.email, "deny-default@example.com");

      const workspace = await createWorkspace(server, session, "Deny Default");
      const { token } = await mintTokenOrFail(server, session, workspace.id, "agent");
      const viaToken = await api<{ user: { email: string } }>(server.baseUrl, "GET", "/api/v1/auth/me", { token });
      assert.equal(viaToken.status, 200);
      assert.equal(viaToken.body.user.email, "deny-default@example.com");

      const forbidden = await api<{ error: { code: string } }>(server.baseUrl, "POST", "/api/v1/tokens", {
        token,
        body: { workspaceId: workspace.id, name: "second" },
      });
      assert.equal(forbidden.status, 403, "an authenticated caller without CSRF or the role is still refused");
    });
  });
});
