/**
 * OAuth 2.0 (authorization code + PKCE) for remote MCP servers.
 *
 * Tokens live in `~/.dirgha/mcp-oauth.json` (mode 0600), never in `mcp.json`
 * and never in a log line. Every request goes through the SSRF guard and the
 * pinned connector, and redirects are never followed with credentials.
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { restrictFilePermissions } from "../utils/fs.js";
import { resolveSafeFetchTarget } from "../utils/url-guard.js";
import { isRedirectStatus, safeFetch } from "../utils/safe-fetch.js";

export interface McpOAuthToken {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms; undefined means the server did not state an expiry. */
  expiresAt?: number;
  tokenType?: string;
  /** Client + endpoint kept alongside the token so it can be refreshed. */
  clientId?: string;
  clientSecret?: string;
  tokenEndpoint?: string;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

export interface OAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
}

export interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
}

export function mcpOAuthStorePath(): string {
  return join(homedir(), ".dirgha", "mcp-oauth.json");
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createPkcePair(): PkcePair {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge, method: "S256" };
}

export async function readMcpOAuthStore(
  path: string = mcpOAuthStorePath(),
): Promise<Record<string, McpOAuthToken>> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as Record<string, McpOAuthToken>;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeMcpOAuthStore(
  path: string,
  store: Record<string, McpOAuthToken>,
): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, "", { mode: 0o600 });
  await restrictFilePermissions(tmp);
  await writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export async function saveMcpOAuthToken(
  server: string,
  token: McpOAuthToken,
  path: string = mcpOAuthStorePath(),
): Promise<void> {
  const store = await readMcpOAuthStore(path);
  store[server] = token;
  await writeMcpOAuthStore(path, store);
}

export async function clearMcpOAuthToken(
  server: string,
  path: string = mcpOAuthStorePath(),
): Promise<boolean> {
  const store = await readMcpOAuthStore(path);
  if (!(server in store)) return false;
  delete store[server];
  await writeMcpOAuthStore(path, store);
  return true;
}

async function fetchJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<unknown> {
  const target = await resolveSafeFetchTarget(url);
  const response = await safeFetch(url, target, {
    method: init.method ?? "GET",
    headers: { accept: "application/json", ...(init.headers ?? {}) },
    ...(init.body !== undefined ? { body: init.body } : {}),
    timeoutMs: 15_000,
  });
  if (isRedirectStatus(response.status)) {
    throw new Error(`OAuth endpoint ${url} answered HTTP ${response.status}; redirects are not followed`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`OAuth endpoint ${url} answered HTTP ${response.status}`);
  }
  return response.json();
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function toToken(raw: Record<string, unknown>, fallbackRefresh?: string): McpOAuthToken {
  const accessToken = typeof raw.access_token === "string" ? raw.access_token : "";
  if (!accessToken) throw new Error("OAuth token response carried no access_token");
  const expiresIn = typeof raw.expires_in === "number" ? raw.expires_in : undefined;
  const refreshToken =
    typeof raw.refresh_token === "string" ? raw.refresh_token : fallbackRefresh;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
    ...(typeof raw.token_type === "string" ? { tokenType: raw.token_type } : {}),
  };
}

function metadataFrom(raw: Record<string, unknown>): OAuthMetadata | null {
  const authorizationEndpoint = raw.authorization_endpoint;
  const tokenEndpoint = raw.token_endpoint;
  if (typeof authorizationEndpoint !== "string" || typeof tokenEndpoint !== "string") return null;
  return {
    authorizationEndpoint,
    tokenEndpoint,
    ...(typeof raw.registration_endpoint === "string"
      ? { registrationEndpoint: raw.registration_endpoint }
      : {}),
  };
}

/** Resolve the authorization + token endpoints for a remote MCP server URL. */
export async function discoverOAuthMetadata(serverUrl: string): Promise<OAuthMetadata> {
  const origin = new URL(serverUrl).origin;
  const candidates = [
    `${origin}/.well-known/oauth-authorization-server`,
    `${origin}/.well-known/oauth-protected-resource`,
  ];
  for (const candidate of candidates) {
    try {
      const body = asRecord(await fetchJson(candidate));
      const direct = metadataFrom(body);
      if (direct) return direct;
      const servers = body.authorization_servers;
      const issuer = Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : null;
      if (issuer) {
        const meta = metadataFrom(
          asRecord(await fetchJson(`${issuer.replace(/\/$/, "")}/.well-known/oauth-authorization-server`)),
        );
        if (meta) return meta;
      }
    } catch {
      /* try the next well-known location */
    }
  }
  throw new Error(`no OAuth metadata found for ${serverUrl}`);
}

/** Dynamic client registration (RFC 7591); returns the issued client credentials. */
export async function registerOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  clientName = "dirgha-cli",
): Promise<RegisteredClient> {
  const body = JSON.stringify({
    client_name: clientName,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  const raw = asRecord(
    await fetchJson(registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
  );
  const clientId = typeof raw.client_id === "string" ? raw.client_id : "";
  if (!clientId) throw new Error("OAuth registration returned no client_id");
  return {
    clientId,
    ...(typeof raw.client_secret === "string" ? { clientSecret: raw.client_secret } : {}),
  };
}

export function buildAuthorizationUrl(opts: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope?: string;
}): string {
  const url = new URL(opts.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("code_challenge", opts.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", opts.state);
  if (opts.scope) url.searchParams.set("scope", opts.scope);
  return url.toString();
}

async function postForm(url: string, fields: Record<string, string>): Promise<McpOAuthToken> {
  const body = new URLSearchParams(fields).toString();
  const raw = asRecord(
    await fetchJson(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    }),
  );
  return toToken(raw, fields.refresh_token);
}

export async function exchangeAuthorizationCode(opts: {
  tokenEndpoint: string;
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  codeVerifier: string;
}): Promise<McpOAuthToken> {
  const fields: Record<string, string> = {
    grant_type: "authorization_code",
    code: opts.code,
    redirect_uri: opts.redirectUri,
    client_id: opts.clientId,
    code_verifier: opts.codeVerifier,
  };
  if (opts.clientSecret) fields.client_secret = opts.clientSecret;
  return await postForm(opts.tokenEndpoint, fields);
}

export async function refreshOAuthToken(opts: {
  tokenEndpoint: string;
  refreshToken: string;
  clientId: string;
  clientSecret?: string;
}): Promise<McpOAuthToken> {
  const fields: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
  };
  if (opts.clientSecret) fields.client_secret = opts.clientSecret;
  return await postForm(opts.tokenEndpoint, fields);
}

export interface PkceLoginOptions {
  serverUrl: string;
  clientName?: string;
  /** Opens the authorization URL for the user; defaults to printing it. */
  openUrl?: (url: string) => void | Promise<void>;
  /** How long to wait for the browser callback (default 5 min). */
  timeoutMs?: number;
}

/**
 * Run the authorization-code + PKCE flow against a loopback redirect and
 * return the issued token. Nothing about the token is printed.
 */
export async function runPkceLogin(opts: PkceLoginOptions): Promise<McpOAuthToken> {
  let settle: (code: string) => void;
  let fail: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const expectedState = randomBytes(16).toString("hex");
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    if (url.searchParams.get("state") !== expectedState) {
      res.end("State mismatch. You can close this window.");
      fail(new Error("OAuth state mismatch on callback"));
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      res.end("No authorization code returned. You can close this window.");
      fail(new Error(url.searchParams.get("error") ?? "OAuth callback carried no code"));
      return;
    }
    res.end("Dirgha is authorized. You can close this window.");
    settle(code);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  try {
    const metadata = await discoverOAuthMetadata(opts.serverUrl);
    const client = metadata.registrationEndpoint
      ? await registerOAuthClient(metadata.registrationEndpoint, redirectUri, opts.clientName)
      : { clientId: "dirgha-cli" };
    const pkce = createPkcePair();
    const authUrl = buildAuthorizationUrl({
      authorizationEndpoint: metadata.authorizationEndpoint,
      clientId: client.clientId,
      redirectUri,
      codeChallenge: pkce.challenge,
      state: expectedState,
    });
    if (opts.openUrl) await opts.openUrl(authUrl);
    else process.stderr.write(`Open this URL to authorize: ${authUrl}\n`);
    const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
    const code = await Promise.race([
      codePromise,
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error("OAuth login timed out waiting for the callback")), timeoutMs).unref(),
      ),
    ]);
    const token = await exchangeAuthorizationCode({
      tokenEndpoint: metadata.tokenEndpoint,
      code,
      redirectUri,
      clientId: client.clientId,
      codeVerifier: pkce.verifier,
      ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
    });
    return {
      ...token,
      clientId: client.clientId,
      tokenEndpoint: metadata.tokenEndpoint,
      ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
    };
  } finally {
    server.close();
  }
}

/** Treat a token as expired when it is within 30 s of its stated expiry. */
export function tokenNeedsRefresh(token: McpOAuthToken, now: number = Date.now()): boolean {
  return token.expiresAt !== undefined && token.expiresAt - 30_000 <= now;
}

/**
 * Bearer provider for an HTTP transport: reads the stored token, refreshes it
 * when it is due, and returns undefined when the server was never authorized.
 */
export function oauthBearerProvider(
  serverName: string,
  path: string = mcpOAuthStorePath(),
): () => Promise<string | undefined> {
  return async () => {
    const store = await readMcpOAuthStore(path);
    const token = store[serverName];
    if (!token) return undefined;
    if (!tokenNeedsRefresh(token)) return token.accessToken;
    if (!token.refreshToken || !token.clientId || !token.tokenEndpoint) {
      return token.accessToken;
    }
    try {
      const refreshed = await refreshOAuthToken({
        tokenEndpoint: token.tokenEndpoint,
        refreshToken: token.refreshToken,
        clientId: token.clientId,
        ...(token.clientSecret ? { clientSecret: token.clientSecret } : {}),
      });
      const next: McpOAuthToken = {
        ...token,
        ...refreshed,
        refreshToken: refreshed.refreshToken ?? token.refreshToken,
      };
      await saveMcpOAuthToken(serverName, next, path);
      return next.accessToken;
    } catch {
      return token.accessToken;
    }
  };
}
