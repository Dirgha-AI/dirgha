/**
 * The whole sign-in flow over real sockets, with a local identity provider.
 *
 * Nothing is mocked on the client side: the flow mints state/nonce/PKCE,
 * opens the authorization URL through a browser adapter that follows the
 * redirect, receives the callback on a real loopback listener, exchanges the
 * code, verifies the RS256 ID token against the provider's JWKS, and stores
 * the session. The fake provider enforces the PKCE challenge and refuses
 * replayed codes, so these scenarios are evidence rather than assertions
 * about stubs.
 */

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type SsoClient, createSsoClient } from "./oidcClient";
import type { SsoStatus } from "./snapshot";
import { createUnconfiguredPlatform } from "./ports";
import type { SessionVault, SsoSession } from "./session";
import { SSO_SESSION_KEY, createMemoryVault } from "./session";
import { discoverEndpoints, type SsoEndpoints } from "./discovery";
import { createFetchHttpClient, type HttpClient } from "./httpClient";
import { createFakeBrowser, type FakeBrowser } from "./testing/browser";
import { type FakeIdp, startFakeIdp } from "./testing/fakeIdp";
import { createTestPlatform, type TestPlatform } from "./testing/platform";

const CLIENT_ID = "dirgha-desktop-test";

let idp: FakeIdp;

beforeEach(async () => {
  idp = await startFakeIdp({ clientId: CLIENT_ID });
});

afterEach(async () => {
  await idp.close();
});

interface Harness {
  client: SsoClient;
  vault: SessionVault;
  browser: FakeBrowser;
  platform: TestPlatform;
  endpoints: SsoEndpoints;
  advance(ms: number): void;
}

async function endpointsOf(http: HttpClient = createFetchHttpClient()): Promise<SsoEndpoints> {
  return discoverEndpoints(http, { issuer: idp.issuer });
}

async function harness(
  options: {
    browser?: FakeBrowser;
    http?: HttpClient;
    vault?: SessionVault;
    endpoints?: SsoEndpoints;
  } = {},
): Promise<Harness> {
  const http = options.http ?? createFetchHttpClient();
  const endpoints = options.endpoints ?? (await endpointsOf(http));
  const browser = options.browser ?? createFakeBrowser();
  const vault = options.vault ?? createMemoryVault();
  const platform = createTestPlatform({ browser, vault });
  let now = Date.now();
  const client = createSsoClient({
    endpoints,
    clientId: CLIENT_ID,
    platform,
    http,
    clock: () => now,
  });
  return {
    client,
    vault,
    browser,
    platform,
    endpoints,
    advance(ms) {
      now += ms;
    },
  };
}

async function storedSession(vault: SessionVault): Promise<SsoSession | null> {
  const raw = await vault.read(SSO_SESSION_KEY);
  return raw ? (JSON.parse(raw) as SsoSession) : null;
}

async function waitForStatus(
  client: SsoClient,
  status: SsoStatus,
  timeoutMs = 3_000,
): Promise<void> {
  const started = Date.now();
  while (client.snapshot().status !== status) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`status stayed ${client.snapshot().status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function deadPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe("desktop SSO end to end", () => {
  it("signs in through the loopback listener and stores nothing in web storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const logs = ["log", "info", "debug", "warn", "error"].map((method) =>
      vi.spyOn(console, method as "log"),
    );
    try {
      const { client, vault, browser, platform } = await harness();

      const identity = await client.signIn();

      expect(identity.email).toBe("asha@example.test");
      expect(identity.subject).toBe("user-asha");
      expect(client.snapshot().status).toBe("signed-in");
      expect(browser.visited).toHaveLength(2);
      expect(browser.visited[1].startsWith(platform.redirectUris[0])).toBe(true);

      const session = await storedSession(vault);
      expect(session?.accessToken).toBe(idp.issuedAccessTokens[0]);
      expect(session?.refreshToken).toBe(idp.issuedRefreshTokens[0]);

      const authorize = idp.authorizeRequests[0];
      expect(authorize.get("code_challenge_method")).toBe("S256");
      expect(authorize.get("code_challenge")).toHaveLength(43);
      expect(authorize.get("state")).toHaveLength(43);
      expect(authorize.get("nonce")).toHaveLength(43);
      expect(authorize.get("redirect_uri")).toBe(platform.redirectUris[0]);

      const exchange = idp.tokenRequests[0];
      expect(exchange.grantType).toBe("authorization_code");
      expect(exchange.codeVerifier).toHaveLength(43);
      expect(
        createHash("sha256")
          .update(exchange.codeVerifier ?? "")
          .digest("base64url"),
      ).toBe(authorize.get("code_challenge"));

      // No token may reach web storage or a log line, and the snapshot the UI
      // renders carries identity fields only.
      expect(setItem).not.toHaveBeenCalled();
      const rendered = JSON.stringify(client.snapshot());
      expect(rendered).not.toContain(session?.accessToken ?? "");
      expect(rendered).not.toContain(session?.refreshToken ?? "");
      for (const spy of logs) {
        for (const call of spy.mock.calls) {
          const line = call.map(String).join(" ");
          expect(line).not.toContain(session?.accessToken ?? "");
          expect(line).not.toContain(session?.refreshToken ?? "");
        }
      }
    } finally {
      setItem.mockRestore();
      for (const spy of logs) spy.mockRestore();
    }
  });

  it("refuses a callback whose state was changed on the way back", async () => {
    const browser = createFakeBrowser({
      rewriteLocation: (location) => {
        const url = new URL(location);
        url.searchParams.set("state", "attacker-state");
        return url.toString();
      },
    });
    const { client, vault } = await harness({ browser });

    await expect(client.signIn()).rejects.toMatchObject({ code: "state_mismatch" });

    expect(client.snapshot().status).toBe("error");
    expect(idp.tokenRequests).toHaveLength(0);
    expect(await storedSession(vault)).toBeNull();
  });

  it("treats a redirect with no state as invalid_state", async () => {
    const browser = createFakeBrowser({
      rewriteLocation: (location) => {
        const url = new URL(location);
        url.searchParams.delete("state");
        return url.toString();
      },
    });
    const { client, vault } = await harness({ browser });

    await expect(client.signIn()).rejects.toMatchObject({ code: "invalid_state" });
    expect(idp.tokenRequests).toHaveLength(0);
    expect(await storedSession(vault)).toBeNull();
  });

  it("reports an expired authorization code without storing a session", async () => {
    idp.setMode("expire-code");
    const { client, vault } = await harness();

    await expect(client.signIn()).rejects.toMatchObject({ code: "expired_code" });
    expect(client.snapshot().status).toBe("error");
    expect(await storedSession(vault)).toBeNull();
  });

  it("refuses an ID token minted for another nonce", async () => {
    idp.setMode("bad-nonce");
    const { client, vault } = await harness();

    await expect(client.signIn()).rejects.toMatchObject({ code: "nonce_mismatch" });
    expect(await storedSession(vault)).toBeNull();
  });

  it("refuses an ID token that names another issuer", async () => {
    idp.setMode("bad-issuer");
    const { client } = await harness();

    await expect(client.signIn()).rejects.toMatchObject({ code: "issuer_mismatch" });
  });

  it("reports Deny from the provider as access_denied", async () => {
    idp.setMode("deny");
    const { client } = await harness();

    await expect(client.signIn()).rejects.toMatchObject({ code: "access_denied" });
    expect(idp.tokenRequests).toHaveLength(0);
  });

  it("reports an unreachable token endpoint as a network failure", async () => {
    const port = await deadPort();
    const endpoints = await endpointsOf();
    const vault = createMemoryVault();
    const offline = createSsoClient({
      endpoints: { ...endpoints, tokenEndpoint: `http://127.0.0.1:${port}/token` },
      clientId: CLIENT_ID,
      platform: createTestPlatform({ browser: createFakeBrowser(), vault }),
      http: createFetchHttpClient({ timeoutMs: 500 }),
    });

    await expect(offline.signIn()).rejects.toMatchObject({ code: "network" });
    expect(await storedSession(vault)).toBeNull();
    expect(offline.snapshot().status).toBe("error");
  });

  it("restores a stored session on relaunch without another request", async () => {
    const first = await harness();
    await first.client.signIn();

    const relaunched = createSsoClient({
      endpoints: first.endpoints,
      clientId: CLIENT_ID,
      platform: createTestPlatform({
        browser: first.browser,
        vault: first.vault,
      }),
      clock: () => Date.now(),
    });

    const restored = await relaunched.restore();
    expect(restored?.subject).toBe("user-asha");
    expect(relaunched.snapshot().status).toBe("signed-in");
    expect(idp.tokenRequests).toHaveLength(1);
  });

  it("refreshes with rotation and persists the new tokens", async () => {
    const { client, vault, advance } = await harness();
    await client.signIn();
    const before = await storedSession(vault);

    advance(400_000);
    const refreshed = await client.refresh();

    expect(refreshed.subject).toBe("user-asha");
    expect(idp.tokenRequests[1].grantType).toBe("refresh_token");
    expect(idp.tokenRequests[1].refreshToken).toBe(before?.refreshToken);
    const after = await storedSession(vault);
    expect(after?.accessToken).not.toBe(before?.accessToken);
    expect(after?.refreshToken).not.toBe(before?.refreshToken);
    expect(after?.refreshToken).toBe(idp.issuedRefreshTokens[1]);
  });

  it("clears the session when the provider rejects the refresh", async () => {
    const { client, vault, advance } = await harness();
    await client.signIn();
    idp.setMode("refresh-fails");

    advance(400_000);
    await expect(client.refresh()).rejects.toMatchObject({ code: "session_expired" });

    expect(client.snapshot().status).toBe("signed-out");
    expect(await storedSession(vault)).toBeNull();
  });

  it("keeps a still-valid session when a refresh fails on the network", async () => {
    const real = createFetchHttpClient();
    let offline = false;
    const flaky: HttpClient = {
      send(request) {
        if (offline) {
          return Promise.reject(Object.assign(new Error("offline"), { code: "network" }));
        }
        return real.send(request);
      },
    };
    const { client, vault } = await harness({ http: flaky });
    await client.signIn();

    offline = true;
    await expect(client.refresh()).rejects.toMatchObject({ code: "network" });
    expect(client.snapshot().status).toBe("signed-in");
    expect(client.snapshot().notice?.code).toBe("network");
    expect(await storedSession(vault)).not.toBeNull();
  });

  it("signs out locally and asks the provider to end the session", async () => {
    const { client, vault } = await harness();
    await client.signIn();
    const session = await storedSession(vault);

    const result = await client.signOut();

    expect(result.revoked).toBe(true);
    expect(idp.logoutRequests).toHaveLength(1);
    expect(idp.logoutRequests[0].get("client_id")).toBe(CLIENT_ID);
    expect(idp.logoutRequests[0].get("id_token_hint")).toBe(session?.idToken);
    expect(await storedSession(vault)).toBeNull();
    expect(client.snapshot().status).toBe("signed-out");
  });

  it("signs out locally even when the provider is unreachable", async () => {
    const { client, vault, endpoints } = await harness();
    await client.signIn();
    const port = await deadPort();
    const offline = createSsoClient({
      endpoints: {
        ...endpoints,
        endSessionEndpoint: `http://127.0.0.1:${port}/logout`,
      },
      clientId: CLIENT_ID,
      platform: createTestPlatform({ browser: createFakeBrowser(), vault }),
      http: createFetchHttpClient({ timeoutMs: 500 }),
    });

    const result = await offline.signOut();
    expect(result.revoked).toBe(false);
    expect(await storedSession(vault)).toBeNull();
  });

  it("cancels a sign-in that is waiting for the browser", async () => {
    const browser: FakeBrowser = {
      opened: [],
      visited: [],
      async openExternal(url) {
        this.opened.push(url);
      },
    };
    const { client } = await harness({ browser });

    const signingIn = client.signIn();
    await waitForStatus(client, "authorizing");
    client.cancel();

    await expect(signingIn).rejects.toMatchObject({ code: "cancelled" });
    expect(client.snapshot().status).toBe("signed-out");
    expect(client.snapshot().error).toBeUndefined();
  });

  it("fails closed when the build has no platform adapters", async () => {
    const client = createSsoClient({
      endpoints: await endpointsOf(),
      clientId: CLIENT_ID,
      platform: createUnconfiguredPlatform(),
    });

    await expect(client.signIn()).rejects.toMatchObject({
      code: "loopback_unavailable",
    });
    expect(client.snapshot().status).toBe("error");
  });

  it("refuses a discovery document that names another issuer", async () => {
    await expect(
      discoverEndpoints(createFetchHttpClient(), {
        issuer: "http://127.0.0.1:1",
        discoveryUrl: `${idp.issuer}/.well-known/openid-configuration`,
      }),
    ).rejects.toMatchObject({ code: "issuer_mismatch" });
  });
});
