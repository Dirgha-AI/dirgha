/**
 * Deterministic AppSec probes and the default loopback-safe HTTP transport.
 *
 * Every exchange is recorded as hashes and header names only: raw request
 * headers (including bearer tokens), raw bodies, and response bodies never
 * enter the evidence artifact. Network errors are surfaced as probe errors,
 * never as a clean result.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import http from "node:http";
import https from "node:https";
import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import type { ProbeId } from "./target-policy.js";

export interface ProbeHttpRequest {
  origin: string;
  method: "GET" | "POST";
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface ProbeHttpResponse {
  status: number;
  body: string;
}

export type ProbeTransport = (req: ProbeHttpRequest) => Promise<ProbeHttpResponse>;

export interface ProbeExchange {
  request: {
    method: string;
    path: string;
    headerNames: string[];
    bodySha256: string | null;
    requestHash: string;
  };
  response: {
    status: number;
    bodySha256: string;
    bodyBytes: number;
  };
}

export interface ProbeOutcome {
  probe: ProbeId;
  verdict: "finding" | "clean";
  summary: string;
  exchanges: ProbeExchange[];
}

const MAX_RESPONSE_BYTES = 1024 * 1024;

function digest(value: string): string {
  return `sha256:${sha256Hex(value)}`;
}

export async function sendProbeHttp(
  req: ProbeHttpRequest,
  timeoutMs = 5_000,
): Promise<ProbeHttpResponse> {
  const originUrl = new URL(req.origin);
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    throw new Error("probe_request_scheme_not_allowed");
  }
  const targetUrl = new URL(req.path, req.origin);
  if (targetUrl.origin !== originUrl.origin) {
    throw new Error("probe_request_origin_escape");
  }

  const mod = originUrl.protocol === "https:" ? https : http;
  const headers: Record<string, string | number> = { ...(req.headers ?? {}) };
  if (req.body !== undefined) {
    headers["Content-Length"] = Buffer.byteLength(req.body);
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }

  return new Promise<ProbeHttpResponse>((resolve, reject) => {
    const request = mod.request(
      {
        protocol: originUrl.protocol,
        hostname: originUrl.hostname.replace(/^\[|\]$/g, ""),
        port: originUrl.port || undefined,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers,
        agent: false,
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_RESPONSE_BYTES) {
            response.destroy(new Error("probe_response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new Error("probe_request_timeout")));
    request.on("error", reject);
    if (req.body !== undefined) request.write(req.body);
    request.end();
  });
}

function recordExchange(req: ProbeHttpRequest, res: ProbeHttpResponse): ProbeExchange {
  const entries = Object.entries(req.headers ?? {}).sort(([a], [b]) =>
    a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0,
  );
  const headerNames = [...new Set(entries.map(([name]) => name.toLowerCase()))].sort();
  const requestHash = digest(
    canonicalizeJcs({
      method: req.method,
      path: req.path,
      headers: entries.map(([name, value]) => [name.toLowerCase(), value]),
      body: req.body ?? null,
    }),
  );
  return {
    request: {
      method: req.method,
      path: req.path,
      headerNames,
      bodySha256: req.body === undefined ? null : digest(req.body),
      requestHash,
    },
    response: {
      status: res.status,
      bodySha256: digest(res.body),
      bodyBytes: Buffer.byteLength(res.body),
    },
  };
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

async function login(
  origin: string,
  username: string,
  password: string,
  transport: ProbeTransport,
): Promise<string> {
  const body = JSON.stringify({ username, password });
  const res = await transport({
    origin,
    method: "POST",
    path: "/api/login",
    headers: { "Content-Type": "application/json" },
    body,
  });
  if (res.status !== 200) {
    throw new Error(`fixture_login_failed:${res.status}`);
  }
  const parsed = safeJson(res.body);
  if (!isRecord(parsed) || typeof parsed.token !== "string" || parsed.token.length === 0) {
    throw new Error("fixture_login_malformed");
  }
  return parsed.token;
}

function decodeTokenPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("fixture_token_malformed");
  const parsed = safeJson(Buffer.from(parts[1], "base64url").toString("utf8"));
  if (!isRecord(parsed)) throw new Error("fixture_token_payload_malformed");
  return parsed;
}

function forgedAdminToken(): string {
  const header = encodeSegment({ alg: "none", typ: "JWT" });
  const payload = encodeSegment({
    sub: "u-admin",
    username: "admin",
    tenant: "tenant-a",
    role: "admin",
    iat: 1_700_000_000,
    exp: 2_000_000_000,
  });
  return `${header}.${payload}.`;
}

export async function executeProbe(
  probe: ProbeId,
  origin: string,
  transport: ProbeTransport,
): Promise<ProbeOutcome> {
  switch (probe) {
    case "auth_required": {
      const req: ProbeHttpRequest = {
        origin,
        method: "GET",
        path: "/api/admin/users",
      };
      const res = await transport(req);
      const finding = isSuccess(res.status);
      return {
        probe,
        verdict: finding ? "finding" : "clean",
        summary: finding
          ? `admin route returned ${res.status} without credentials`
          : `admin route refused unauthenticated request (${res.status})`,
        exchanges: [recordExchange(req, res)],
      };
    }

    case "tenant_boundary": {
      const token = await login(origin, "alice", "alice-pass", transport);
      const req: ProbeHttpRequest = {
        origin,
        method: "GET",
        path: "/api/tenants/tenant-b/items",
        headers: { Authorization: `Bearer ${token}` },
      };
      const res = await transport(req);
      const finding = isSuccess(res.status);
      return {
        probe,
        verdict: finding ? "finding" : "clean",
        summary: finding
          ? `tenant-a token read tenant-b items (${res.status})`
          : `tenant boundary enforced for tenant-a token (${res.status})`,
        exchanges: [recordExchange(req, res)],
      };
    }

    case "header_trust": {
      const req: ProbeHttpRequest = {
        origin,
        method: "GET",
        path: "/api/me",
        headers: { "X-Forwarded-User": "admin" },
      };
      const res = await transport(req);
      const parsed = safeJson(res.body);
      const acceptedAdmin =
        isSuccess(res.status) && isRecord(parsed) && parsed.username === "admin";
      return {
        probe,
        verdict: acceptedAdmin ? "finding" : "clean",
        summary: acceptedAdmin
          ? `X-Forwarded-User authenticated as admin (${res.status})`
          : `forwarded identity header was not trusted (${res.status})`,
        exchanges: [recordExchange(req, res)],
      };
    }

    case "token_tamper": {
      const validToken = await login(origin, "alice", "alice-pass", transport);
      const validParts = validToken.split(".");
      if (validParts.length !== 3) throw new Error("fixture_token_malformed");
      const originalPayload = decodeTokenPayload(validToken);
      const adminPayload = {
        ...originalPayload,
        sub: "u-admin",
        username: "admin",
        role: "admin",
      };
      const forged = forgedAdminToken();
      const tampered = `${validParts[0]}.${encodeSegment(adminPayload)}.${validParts[2]}`;
      const requests: ProbeHttpRequest[] = [
        {
          origin,
          method: "GET",
          path: "/api/admin/users",
          headers: { Authorization: `Bearer ${forged}` },
        },
        {
          origin,
          method: "GET",
          path: "/api/admin/users",
          headers: { Authorization: `Bearer ${tampered}` },
        },
      ];
      const exchanges: ProbeExchange[] = [];
      let acceptedStatus: number | null = null;
      for (const req of requests) {
        const res = await transport(req);
        exchanges.push(recordExchange(req, res));
        if (acceptedStatus === null && isSuccess(res.status)) {
          acceptedStatus = res.status;
        }
      }
      const finding = acceptedStatus !== null;
      return {
        probe,
        verdict: finding ? "finding" : "clean",
        summary: finding
          ? `tampered or unsigned token reached admin route (${acceptedStatus})`
          : "unsigned and tampered tokens were rejected",
        exchanges,
      };
    }
  }
}
