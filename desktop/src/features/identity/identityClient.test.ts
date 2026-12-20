import { describe, expect, it, vi } from "vitest";

import type { ControlPlaneConnection } from "../controlplane/controlPlaneConnection";
import {
  createControlPlaneIdentityClient,
  unavailableIdentityClient,
  type ControlPlaneIdentityOptions,
} from "./identityClient";

const connection: ControlPlaneConnection = {
  baseUrl: "http://127.0.0.1:4100",
  authMode: "token",
  token: "drg_live_test",
  workspaceId: null,
};

const user = { id: "usr_1", email: "ada@example.com", name: "Ada Lovelace" };
const workspaces = [
  { id: "wsp_1", name: "Analytical Engines", slug: "analytical", role: "admin" },
  { id: "wsp_2", name: "Difference Lab", slug: "difference", role: "viewer" },
];

function json(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? "" : JSON.stringify(body)),
  } as unknown as Response;
}

type FetchImpl = typeof fetch;

function clientWith(
  handler: (url: string, init: RequestInit) => Response | Error,
  overrides: Partial<ControlPlaneIdentityOptions> = {},
) {
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const result = handler(url, init);
    if (result instanceof Error) throw result;
    return result;
  });
  const onWorkspaceChange = vi.fn();
  const onLocalSignOut = vi.fn();
  const client = createControlPlaneIdentityClient({
    connection,
    fetchImpl: fetchImpl as unknown as FetchImpl,
    onWorkspaceChange,
    onLocalSignOut,
    ...overrides,
  });
  return { client, fetchImpl, onWorkspaceChange, onLocalSignOut };
}

function happyPath(overrides: Record<string, Response | Error> = {}) {
  return (url: string): Response | Error => {
    const path = new URL(url).pathname;
    if (overrides[path]) return overrides[path];
    if (path === "/api/v1/auth/me") return json(200, { user, workspaces });
    if (path.endsWith("/devices")) {
      return json(200, {
        devices: [
          {
            id: "dev_1",
            hostname: "ada-laptop",
            platform: "linux",
            repo: "dirgha",
            branch: "main",
            lastSeenAt: "2026-12-19T10:00:00.000Z",
          },
        ],
      });
    }
    if (path.endsWith("/tokens")) {
      return json(200, {
        tokens: [
          {
            id: "atk_1",
            name: "CI runner",
            tokenPrefix: "drg_live_abc",
            lastUsedAt: null,
            revokedAt: null,
          },
        ],
      });
    }
    return json(404, { error: { message: "not found" } });
  };
}

describe("control-plane identity client", () => {
  it("loads the account, its organizations and the device/token lists", async () => {
    const { client, fetchImpl } = clientWith(happyPath());

    const result = await client.load();

    expect(result).toEqual({
      status: "ready",
      snapshot: {
        user,
        memberships: [
          { id: "wsp_1", name: "Analytical Engines", slug: "analytical", role: "admin" },
          { id: "wsp_2", name: "Difference Lab", slug: "difference", role: "viewer" },
        ],
        activeMembershipId: "wsp_1",
        sessions: {
          status: "ready",
          omitted: null,
          items: [
            {
              id: "dev_1",
              kind: "device",
              label: "ada-laptop",
              detail: "linux · dirgha · main",
              lastSeenAt: "2026-12-19T10:00:00.000Z",
              revocable: false,
            },
            {
              id: "atk_1",
              kind: "access_token",
              label: "CI runner",
              detail: "drg_live_abc",
              lastSeenAt: null,
              revocable: true,
            },
          ],
        },
      },
    });
    const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(urls).toContain("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/devices");
    expect(urls).toContain("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/tokens");
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer drg_live_test");
  });

  it("uses the chosen organization instead of the first one", async () => {
    const { client, fetchImpl } = clientWith(happyPath(), {
      connection: { ...connection, workspaceId: "wsp_2" },
    });

    const result = await client.load();

    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.snapshot.activeMembershipId).toBe("wsp_2");
    }
    const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("/workspaces/wsp_2/devices"))).toBe(true);
  });

  it("treats a 401 on the session endpoint as not signed in", async () => {
    const { client } = clientWith(
      happyPath({ "/api/v1/auth/me": json(401, { error: { message: "no session" } }) }),
    );
    await expect(client.load()).resolves.toEqual({ status: "signed_out" });
  });

  it("names an unreachable service and a server failure honestly", async () => {
    const offline = clientWith(() => new TypeError("Failed to fetch"));
    await expect(offline.client.load()).rejects.toMatchObject({
      kind: "unreachable",
    });

    const broken = clientWith(
      happyPath({ "/api/v1/auth/me": json(500, { error: { message: "boom" } }) }),
    );
    await expect(broken.client.load()).rejects.toMatchObject({ kind: "failed" });
  });

  it("fails closed when the account body does not match the contract", async () => {
    const { client } = clientWith(
      happyPath({ "/api/v1/auth/me": json(200, { user: { id: "usr_1" }, workspaces: [] }) }),
    );
    await expect(client.load()).rejects.toMatchObject({
      kind: "invalid_response",
    });
  });

  it("keeps the device list when the token list needs a higher role", async () => {
    const { client } = clientWith(
      happyPath({ "/api/v1/workspaces/wsp_1/tokens": json(403, { error: { message: "admin" } }) }),
    );
    const result = await client.load();

    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.snapshot.sessions).toMatchObject({
        status: "ready",
        omitted: "The access-token list needs an admin role in this organization.",
      });
      expect(result.snapshot.sessions.status === "ready" &&
        result.snapshot.sessions.items.map((item) => item.kind)).toEqual(["device"]);
    }
  });

  it("reports both lists unavailable when neither can be read", async () => {
    const denied = json(403, { error: { message: "forbidden" } });
    const { client } = clientWith(
      happyPath({
        "/api/v1/workspaces/wsp_1/devices": denied,
        "/api/v1/workspaces/wsp_1/tokens": denied,
      }),
    );
    const result = await client.load();

    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.snapshot.sessions.status).toBe("unavailable");
      if (result.snapshot.sessions.status === "unavailable") {
        expect(result.snapshot.sessions.reason).toMatch(/admin role/);
      }
    }
  });

  it("switches organizations only when the account really has them", async () => {
    const { client, onWorkspaceChange, fetchImpl } = clientWith(happyPath());

    await client.switchAccount("wsp_2");
    expect(onWorkspaceChange).toHaveBeenCalledWith("wsp_2");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await expect(client.switchAccount("wsp_missing")).rejects.toMatchObject({
      kind: "failed",
    });
    expect(onWorkspaceChange).toHaveBeenCalledTimes(1);

    const result = await client.load();
    expect(result.status).toBe("ready");
    const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("/workspaces/wsp_2/devices"))).toBe(true);
  });

  it("revokes an access token through the workspace token route", async () => {
    const { client, fetchImpl } = clientWith((url, init) => {
      if (init.method === "DELETE") return json(204, null);
      return happyPath()(url);
    });

    await client.revokeSession("atk_1");

    const call = fetchImpl.mock.calls.find(([, init]) => init.method === "DELETE");
    expect(call).toBeTruthy();
    expect(String(call?.[0])).toBe(
      "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/tokens/atk_1",
    );
  });

  it("keeps a revocation failure typed instead of claiming success", async () => {
    const { client } = clientWith((url, init) => {
      if (init.method === "DELETE") return json(404, { error: { message: "gone" } });
      return happyPath()(url);
    });
    await expect(client.revokeSession("atk_1")).rejects.toMatchObject({
      kind: "not_supported",
    });
  });

  it("ends a cookie session on the server and always clears the local device", async () => {
    const { client, fetchImpl, onLocalSignOut } = clientWith(
      happyPath({ "/api/v1/auth/logout": json(204, null) }),
      {
        connection: { ...connection, authMode: "session", token: "" },
      },
    );

    await client.signOut();

    const call = fetchImpl.mock.calls.find(([, init]) => init.method === "POST");
    expect(String(call?.[0])).toBe("http://127.0.0.1:4100/api/v1/auth/logout");
    expect(onLocalSignOut).toHaveBeenCalledTimes(1);
  });

  it("clears a bearer credential locally without inventing a server session", async () => {
    const { client, fetchImpl, onLocalSignOut } = clientWith(happyPath());

    await client.signOut();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onLocalSignOut).toHaveBeenCalledTimes(1);
  });

  it("still signs out locally when the server session already expired", async () => {
    const { client, onLocalSignOut } = clientWith(
      happyPath({ "/api/v1/auth/logout": json(401, { error: { message: "expired" } }) }),
      { connection: { ...connection, authMode: "session", token: "" } },
    );

    await client.signOut();
    expect(onLocalSignOut).toHaveBeenCalledTimes(1);
  });
});

describe("unavailable identity client", () => {
  it("fails every operation with unconfigured and no sample data", async () => {
    const client = unavailableIdentityClient("nothing configured");
    await expect(client.load()).rejects.toMatchObject({
      kind: "unconfigured",
      message: "nothing configured",
    });
    await expect(client.switchAccount("wsp_1")).rejects.toMatchObject({
      kind: "unconfigured",
    });
    await expect(client.signOut()).rejects.toMatchObject({ kind: "unconfigured" });
    await expect(client.revokeSession("atk_1")).rejects.toMatchObject({
      kind: "unconfigured",
    });
  });
});
