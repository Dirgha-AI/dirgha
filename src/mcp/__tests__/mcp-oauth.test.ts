/**
 * M-03: PKCE OAuth against a loopback authorization server, token storage
 * outside mcp.json (0600), and refresh-on-expiry for the bearer provider.
 */

import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearMcpOAuthToken,
  createPkcePair,
  discoverOAuthMetadata,
  oauthBearerProvider,
  readMcpOAuthStore,
  runPkceLogin,
  saveMcpOAuthToken,
} from "../oauth.js";

const servers: Server[] = [];
let dir: string;
let storePath: string;

async function startAuthServer(): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      json(200, {
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
      });
      return;
    }
    if (url.pathname === "/register" && req.method === "POST") {
      json(200, { client_id: "client-1" });
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "authorization_code" && form.get("code") === "the-code") {
          json(200, { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, token_type: "Bearer" });
          return;
        }
        if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "rt-1") {
          json(200, { access_token: "at-2", expires_in: 3600 });
          return;
        }
        json(400, { error: "invalid_grant" });
      });
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
  dir = await mkdtemp(join(tmpdir(), "dirgha-mcp-oauth-"));
  storePath = join(dir, "mcp-oauth.json");
});

afterEach(async () => {
  delete process.env.DIRGHA_ALLOW_PRIVATE_FETCH;
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  await rm(dir, { recursive: true, force: true });
});

describe("MCP OAuth (M-03)", () => {
  it("builds an S256 PKCE pair", () => {
    const pair = createPkcePair();
    expect(pair.method).toBe("S256");
    const expected = createHash("sha256")
      .update(pair.verifier)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(pair.challenge).toBe(expected);
    expect(createPkcePair().verifier).not.toBe(pair.verifier);
  });

  it("discovers the authorization server metadata", async () => {
    const base = await startAuthServer();
    const meta = await discoverOAuthMetadata(`${base}/mcp`);
    expect(meta).toEqual({
      authorizationEndpoint: `${base}/authorize`,
      tokenEndpoint: `${base}/token`,
      registrationEndpoint: `${base}/register`,
    });
  });

  it("runs the PKCE login end to end and stores the token 0600 outside mcp.json", async () => {
    const base = await startAuthServer();
    let seenUrl = "";
    const token = await runPkceLogin({
      serverUrl: `${base}/mcp`,
      timeoutMs: 5_000,
      openUrl: async (authUrl) => {
        seenUrl = authUrl;
        const url = new URL(authUrl);
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        expect(url.searchParams.get("client_id")).toBe("client-1");
        const state = url.searchParams.get("state");
        await fetch(`${url.searchParams.get("redirect_uri")}?code=the-code&state=${state}`);
      },
    });
    expect(seenUrl).toContain("/authorize");
    expect(token).toMatchObject({
      accessToken: "at-1",
      refreshToken: "rt-1",
      clientId: "client-1",
      tokenEndpoint: `${base}/token`,
    });

    await saveMcpOAuthToken("remote", token, storePath);
    const mode = (await stat(storePath)).mode & 0o777;
    expect(mode).toBe(0o600);
    const raw = await readFile(storePath, "utf8");
    expect(raw).toContain("at-1");
    expect(raw).not.toContain("the-code");
    expect(await readMcpOAuthStore(storePath)).toHaveProperty("remote");
    expect(await clearMcpOAuthToken("remote", storePath)).toBe(true);
    expect(await clearMcpOAuthToken("remote", storePath)).toBe(false);
  });

  it("refreshes an expired token through the bearer provider", async () => {
    const base = await startAuthServer();
    await saveMcpOAuthToken(
      "remote",
      {
        accessToken: "at-1",
        refreshToken: "rt-1",
        expiresAt: Date.now() - 1_000,
        clientId: "client-1",
        tokenEndpoint: `${base}/token`,
      },
      storePath,
    );
    const provider = oauthBearerProvider("remote", storePath);
    expect(await provider()).toBe("at-2");
    expect((await readMcpOAuthStore(storePath)).remote?.accessToken).toBe("at-2");
    expect(await oauthBearerProvider("missing", storePath)()).toBeUndefined();
  });
});
