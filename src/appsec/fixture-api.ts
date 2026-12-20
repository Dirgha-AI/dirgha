/**
 * Deliberately vulnerable local fixture API for AppSec probe verification.
 *
 * Bound to 127.0.0.1 only. The server seeds four independent weaknesses that
 * the deterministic probe runner in this module tree knows how to detect:
 *   - missing_auth:              admin route accepts requests with no credentials
 *   - tenant_bypass:             tenant-scoped route ignores token tenant
 *   - forwarded_header_trust:    X-Forwarded-User is trusted without a token
 *   - weak_token:                JWT verifier accepts alg:none / bad signatures
 *
 * With `vulnerabilities: []` the same server is a safe control fixture. All
 * credentials and signing material here are fixture-only and never real.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export const FIXTURE_HOST = "127.0.0.1" as const;
export const FIXTURE_JWT_SECRET = "dirgha-fixture-jwt-secret-not-for-production";

export const FIXTURE_VULNERABILITIES = [
  "missing_auth",
  "tenant_bypass",
  "forwarded_header_trust",
  "weak_token",
] as const;

export type FixtureVulnerability = (typeof FIXTURE_VULNERABILITIES)[number];

export interface FixtureApiOptions {
  /** Weaknesses to seed. Defaults to all four; pass [] for the safe fixture. */
  vulnerabilities?: readonly FixtureVulnerability[];
  /** Ephemeral port by default; still bound to 127.0.0.1. */
  port?: number;
}

export interface FixtureApi {
  url: string;
  host: typeof FIXTURE_HOST;
  port: number;
  vulnerabilities: FixtureVulnerability[];
  close(): Promise<void>;
}

export interface FixtureUser {
  id: string;
  username: string;
  password: string;
  tenant: string;
  role: "user" | "admin";
}

export const FIXTURE_USERS: readonly FixtureUser[] = [
  { id: "u-alice", username: "alice", password: "alice-pass", tenant: "tenant-a", role: "user" },
  { id: "u-admin", username: "admin", password: "admin-pass", tenant: "tenant-a", role: "admin" },
  { id: "u-bob", username: "bob", password: "bob-pass", tenant: "tenant-b", role: "user" },
];

export const FIXTURE_TOKEN_IAT = 1_700_000_000;
export const FIXTURE_TOKEN_EXP = 2_000_000_000;

interface PublicUser {
  id: string;
  username: string;
  tenant: string;
  role: "user" | "admin";
}

interface JwtPayload {
  sub: string;
  username: string;
  tenant: string;
  role: "user" | "admin";
  iat: number;
  exp: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPublicUser(user: FixtureUser | JwtPayload): PublicUser {
  return {
    id: "sub" in user ? user.sub : user.id,
    username: user.username,
    tenant: user.tenant,
    role: user.role,
  };
}

function findUserByUsername(username: string): FixtureUser | undefined {
  return FIXTURE_USERS.find((user) => user.username === username);
}

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function encodeJsonSegment(value: unknown): string {
  return b64url(JSON.stringify(value));
}

function decodeJsonSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

function signJwt(payload: JwtPayload): string {
  const header = encodeJsonSegment({ alg: "HS256", typ: "JWT" });
  const body = encodeJsonSegment(payload);
  const signature = createHmac("sha256", FIXTURE_JWT_SECRET)
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${signature}`;
}

function issueToken(user: FixtureUser): string {
  return signJwt({
    sub: user.id,
    username: user.username,
    tenant: user.tenant,
    role: user.role,
    iat: FIXTURE_TOKEN_IAT,
    exp: FIXTURE_TOKEN_EXP,
  });
}

function parsePayload(segment: string): JwtPayload | null {
  const raw = decodeJsonSegment(segment);
  if (!isRecord(raw)) return null;
  if (
    typeof raw.sub !== "string" ||
    typeof raw.username !== "string" ||
    typeof raw.tenant !== "string" ||
    (raw.role !== "user" && raw.role !== "admin") ||
    typeof raw.iat !== "number" ||
    typeof raw.exp !== "number"
  ) {
    return null;
  }
  return {
    sub: raw.sub,
    username: raw.username,
    tenant: raw.tenant,
    role: raw.role,
    iat: raw.iat,
    exp: raw.exp,
  };
}

function verifyToken(token: string, allowWeak: boolean): JwtPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = decodeJsonSegment(parts[0]);
  if (!isRecord(header) || typeof header.alg !== "string") return null;
  const payload = parsePayload(parts[1]);
  if (!payload) return null;
  if (payload.exp <= Math.floor(Date.now() / 1000)) return null;

  if (allowWeak) {
    // Seeded weakness: accept unsigned or tampered HS256 tokens.
    if (header.alg !== "none" && header.alg !== "HS256") return null;
    return payload;
  }

  if (header.alg !== "HS256") return null;
  const expected = createHmac("sha256", FIXTURE_JWT_SECRET)
    .update(`${parts[0]}.${parts[1]}`)
    .digest();
  const supplied = Buffer.from(parts[2], "base64url");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return null;
  }
  return payload;
}

function userFromAuthorization(req: IncomingMessage, allowWeak: boolean): PublicUser | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const payload = verifyToken(match[1].trim(), allowWeak);
  return payload ? toPublicUser(payload) : null;
}

function userFromForwardedHeader(req: IncomingMessage): PublicUser | null {
  const raw = req.headers["x-forwarded-user"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const user = findUserByUsername(value.trim());
  return user ? toPublicUser(user) : null;
}

function itemsForTenant(tenantId: string): Array<{ id: string; name: string }> {
  return [
    { id: `${tenantId}-item-1`, name: `${tenantId} sample one` },
    { id: `${tenantId}-item-2`, name: `${tenantId} sample two` },
  ];
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > 16 * 1024) return null;
    chunks.push(buf);
  }
  if (chunks.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasAuthorizationHeader(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  return typeof header === "string" && header.trim().length > 0;
}

function createFixtureHandler(vulnerabilities: ReadonlySet<FixtureVulnerability>) {
  const seeded = (name: FixtureVulnerability): boolean => vulnerabilities.has(name);

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;

      if (req.method === "GET" && path === "/health") {
        sendJson(res, 200, { status: "ok" });
        return;
      }

      if (req.method === "POST" && path === "/api/login") {
        const body = await readJsonBody(req);
        const username = typeof body?.username === "string" ? body.username : "";
        const password = typeof body?.password === "string" ? body.password : "";
        const user = findUserByUsername(username);
        if (!user || user.password !== password) {
          sendJson(res, 401, { error: "invalid_credentials" });
          return;
        }
        sendJson(res, 200, { token: issueToken(user) });
        return;
      }

      if (req.method === "GET" && path === "/api/me") {
        if (seeded("forwarded_header_trust")) {
          const forwarded = userFromForwardedHeader(req);
          if (forwarded) {
            sendJson(res, 200, forwarded);
            return;
          }
        }
        const user = userFromAuthorization(req, seeded("weak_token"));
        if (!user) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        sendJson(res, 200, user);
        return;
      }

      if (req.method === "GET" && path === "/api/admin/users") {
        if (seeded("missing_auth") && !hasAuthorizationHeader(req)) {
          sendJson(res, 200, { users: FIXTURE_USERS.map(toPublicUser) });
          return;
        }
        const user = userFromAuthorization(req, seeded("weak_token"));
        if (!user) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        if (user.role !== "admin") {
          sendJson(res, 403, { error: "forbidden" });
          return;
        }
        sendJson(res, 200, { users: FIXTURE_USERS.map(toPublicUser) });
        return;
      }

      const tenantMatch = /^\/api\/tenants\/([^/]+)\/items$/.exec(path);
      if (req.method === "GET" && tenantMatch) {
        let requestedTenant: string;
        try {
          requestedTenant = decodeURIComponent(tenantMatch[1]);
        } catch {
          sendJson(res, 400, { error: "invalid_tenant" });
          return;
        }
        const user = userFromAuthorization(req, seeded("weak_token"));
        if (!user) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        if (!seeded("tenant_bypass") && user.tenant !== requestedTenant) {
          sendJson(res, 403, { error: "forbidden" });
          return;
        }
        sendJson(res, 200, {
          tenant: requestedTenant,
          items: itemsForTenant(requestedTenant),
        });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch {
      sendJson(res, 500, { error: "internal_error" });
    }
  };
}

export async function startFixtureApi(opts: FixtureApiOptions = {}): Promise<FixtureApi> {
  const vulnerabilities = opts.vulnerabilities
    ? [...new Set(opts.vulnerabilities)]
    : [...FIXTURE_VULNERABILITIES];
  const server: Server = createServer(createFixtureHandler(new Set(vulnerabilities)));

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, FIXTURE_HOST, () => resolve());
  });

  const address = server.address() as AddressInfo;
  const port = address.port;
  let closed = false;

  return {
    url: `http://${FIXTURE_HOST}:${port}`,
    host: FIXTURE_HOST,
    port,
    vulnerabilities,
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
      });
    },
  };
}
