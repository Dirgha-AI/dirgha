import { describe, expect, it, vi } from "vitest";

import { EnterpriseError, HttpEnterpriseClient } from "./enterpriseClient";

const target = { baseUrl: "http://127.0.0.1:4100", authMode: "token" as const, token: "drg_live_t" };

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/**
 * A fixture control plane: a path → response table behind one fetch stub.
 * Unknown paths answer 404, exactly like the real router.
 */
function fixtureServer(routes: Record<string, unknown>) {
  const fetchImpl = vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (!(path in routes)) {
      return jsonResponse(404, { error: { code: "not_found", message: `No route ${path}` } });
    }
    const entry = routes[path];
    if (entry instanceof Error) throw entry;
    if (entry instanceof Response || (typeof entry === "object" && entry !== null && "ok" in entry)) {
      return entry as Response;
    }
    return jsonResponse(200, entry);
  });
  return { client: new HttpEnterpriseClient(target, fetchImpl as unknown as typeof fetch), fetchImpl };
}

const identityRoutes = {
  "/api/v1/auth/me": {
    user: { id: "usr_1", email: "owner@example.com", name: "Ada" },
    workspaces: [{ id: "wsp_1", name: "Acme", slug: "acme", role: "owner" }],
  },
  "/api/v1/auth/providers": { github: true, google: false, oidc: true, password: true },
  "/api/v1/auth/mfa/status": { enabled: true, recoveryCodesRemaining: 5 },
};

describe("HttpEnterpriseClient", () => {
  it("reads identity, SSO providers and MFA status from the control plane", async () => {
    const { client, fetchImpl } = fixtureServer(identityRoutes);
    const identity = await client.identity();
    expect(identity.user).toEqual({ id: "usr_1", email: "owner@example.com", name: "Ada" });
    expect(identity.workspaces).toEqual([{ id: "wsp_1", name: "Acme", role: "owner" }]);
    expect(identity.providers).toEqual({ github: true, google: false, oidc: true, password: true });
    expect(identity.mfa).toEqual({ enabled: true, recoveryCodesRemaining: 5 });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/auth/me");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer drg_live_t");
    expect(init.credentials).toBe("omit");
  });

  it("summarises policy manifests: status, tool rules and frameworks", async () => {
    const { client, fetchImpl } = fixtureServer({
      "/api/v1/policies": {
        policies: [
          {
            id: "pol_1",
            name: "Developer Safe",
            status: "signed",
            signedAt: "2026-12-01T00:00:00.000Z",
            manifest: {
              manifest_version: "1.1",
              frameworks: ["EU-AI-ACT", 7],
              tools: { fs_read: { class: "read" }, shell: { class: "irreversible" } },
            },
          },
          { id: "pol_2", name: "Draft", status: "draft", manifest: {} },
        ],
      },
    });
    const policies = await client.policies("wsp_1");
    expect(policies.policies).toEqual([
      {
        id: "pol_1",
        name: "Developer Safe",
        status: "signed",
        ruleCount: 2,
        frameworks: ["EU-AI-ACT"],
        signedAt: "2026-12-01T00:00:00.000Z",
      },
      { id: "pol_2", name: "Draft", status: "draft", ruleCount: 0, frameworks: [], signedAt: null },
    ]);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/policies?workspaceId=wsp_1");
  });

  it("lists members with pending invites and seats", async () => {
    const { client } = fixtureServer({
      "/api/v1/workspaces/wsp_1/members": {
        members: [{ userId: "usr_1", email: "owner@example.com", role: "owner", createdAt: "2026-01-01" }],
      },
      "/api/v1/workspaces/wsp_1/invites": {
        invites: [
          {
            id: "inv_1",
            email: "new@example.com",
            role: "viewer",
            createdAt: "2026-12-01",
            expiresAt: "2026-12-08",
            acceptedAt: null,
            revokedAt: null,
          },
        ],
        seats: { used: 1, limit: 5 },
      },
    });
    const members = await client.members("wsp_1");
    expect(members.members).toEqual([
      { userId: "usr_1", email: "owner@example.com", role: "owner", joinedAt: "2026-01-01" },
    ]);
    expect(members.invites?.[0]?.email).toBe("new@example.com");
    expect(members.seats).toEqual({ used: 1, limit: 5 });
  });

  it("keeps the member roster when the invite list is forbidden for this role", async () => {
    const { client } = fixtureServer({
      "/api/v1/workspaces/wsp_1/members": {
        members: [{ userId: "usr_2", email: "viewer@example.com", role: "viewer", createdAt: "2026-02-01" }],
      },
      "/api/v1/workspaces/wsp_1/invites": jsonResponse(403, {
        error: { code: "forbidden", message: "Requires admin" },
      }),
    });
    const members = await client.members("wsp_1");
    expect(members.members).toHaveLength(1);
    expect(members.invites).toBeNull();
    expect(members.seats).toBeNull();
  });

  it("reads the billing plan, usage quota and invoice orders", async () => {
    const { client, fetchImpl } = fixtureServer({
      "/api/v1/billing/status": {
        workspaceId: "wsp_1",
        plan: "team",
        status: "active",
        expiresAt: "2027-01-01T00:00:00.000Z",
        provider: "razorpay",
        hasPaidAccess: true,
        orders: [
          {
            id: "ord_1",
            provider: "razorpay",
            kind: "subscription",
            amountMinor: 499900,
            currency: "inr",
            status: "paid",
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      },
      "/api/v1/chat/quota": { used: 120, limit: 500, remaining: 380, paid: true, plan: "team" },
    });
    const billing = await client.billing("wsp_1");
    expect(billing.plan).toBe("team");
    expect(billing.hasPaidAccess).toBe(true);
    expect(billing.usage).toEqual({ used: 120, limit: 500, remaining: 380 });
    expect(billing.invoices[0]?.amountMinor).toBe(499900);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:4100/api/v1/billing/status?workspaceId=wsp_1",
      "http://127.0.0.1:4100/api/v1/chat/quota?workspaceId=wsp_1",
    ]);
  });

  it("reads recent runs as activity without inventing an outcome", async () => {
    const { client, fetchImpl } = fixtureServer({
      "/api/v1/runs": {
        runs: [
          {
            id: "run_1",
            title: "Nightly scan",
            outcome: "pass",
            createdBy: "usr_1",
            createdAt: "2026-12-19T00:00:00.000Z",
            trace: { traceId: "trc_1" },
          },
          {
            id: "run_2",
            title: "Still going",
            outcome: null,
            createdBy: "usr_2",
            createdAt: "2026-12-19T01:00:00.000Z",
            trace: null,
          },
        ],
      },
    });
    const activity = await client.activity("wsp_1");
    expect(activity.events.map((event) => event.outcome)).toEqual(["pass", null]);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/runs?workspaceId=wsp_1&limit=25");
  });

  it("reads the audit trace ledger with its valid/invalid counts", async () => {
    const { client } = fixtureServer({
      "/api/v1/traces": {
        traces: [
          {
            id: "trc_1",
            source: "gateway",
            traceId: "trace-1",
            entryCount: 3,
            valid: false,
            verificationReason: "chain_broken_at_index_1",
            chainHead: "a".repeat(64),
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
        counts: { total: 1, valid: 0, invalid: 1 },
      },
    });
    const audit = await client.auditLog("wsp_1");
    expect(audit.entries[0]?.verificationReason).toBe("chain_broken_at_index_1");
    expect(audit.valid).toBe(0);
    expect(audit.invalid).toBe(1);
  });

  it("refuses a malformed answer instead of filling in a row", async () => {
    const { client } = fixtureServer({
      "/api/v1/workspaces/wsp_1/members": {
        members: [{ userId: "usr_1", role: "owner" }],
      },
      "/api/v1/workspaces/wsp_1/invites": jsonResponse(403, { error: { code: "forbidden", message: "no" } }),
    });
    await expect(client.members("wsp_1")).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("names an unreachable control plane instead of surfacing a network error", async () => {
    const { client } = fixtureServer({ "/api/v1/auth/me": new TypeError("Failed to fetch") });
    const failure = (await client.identity().catch((error: unknown) => error)) as EnterpriseError;
    expect(failure.kind).toBe("unreachable");
    expect(failure.message).toMatch(/did not answer/);
  });

  it("maps a rejected token to unauthorized and keeps the server's words", async () => {
    const { client } = fixtureServer({
      "/api/v1/auth/me": jsonResponse(401, {
        error: { code: "unauthenticated", message: "Authentication required" },
      }),
    });
    const failure = (await client.identity().catch((error: unknown) => error)) as EnterpriseError;
    expect(failure.kind).toBe("unauthorized");
    expect(failure.status).toBe(401);
    expect(failure.message).toBe("Authentication required");
  });

  it("rejects a non-JSON answer", async () => {
    const broken = {
      ok: true,
      status: 200,
      text: async () => "<html>proxy error</html>",
    } as unknown as Response;
    const { client } = fixtureServer({ "/api/v1/auth/me": broken });
    await expect(client.identity()).rejects.toMatchObject({ kind: "invalid_response" });
  });
});
