/**
 * Gateway request security primitives: constant-time auth, Host/Origin rules,
 * HTTP framing (smuggling) validation, body-size policy, and upstream SSRF
 * validation. Kept separate from server.ts so each rule is unit-testable
 * without starting a listener.
 */

import * as crypto from "node:crypto";
import type * as http from "node:http";
import { isIP } from "node:net";

export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
export const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 120_000;

export class RequestRejectedError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "RequestRejectedError";
    this.status = status;
    this.code = code;
  }
}

export class UpstreamUrlError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UpstreamUrlError";
    this.code = code;
  }
}

/** Constant-time comparison of two secret strings (hashes hide length). */
export function timingSafeTokenEquals(presented: string, expected: string): boolean {
  if (typeof presented !== "string" || typeof expected !== "string" || expected.length === 0) return false;
  const presentedDigest = crypto.createHash("sha256").update(presented, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(presentedDigest, expectedDigest);
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined;
  return value;
}

/**
 * Extracts the gateway credential from Authorization (Bearer) or x-api-key.
 * If both are supplied they must agree; conflicting credentials are rejected.
 */
export function extractGatewayCredential(headers: http.IncomingHttpHeaders): string | null {
  const authorization = singleHeader(headers.authorization);
  const apiKey = singleHeader(headers["x-api-key"]);
  let bearer: string | null = null;
  if (authorization !== undefined) {
    const match = /^Bearer\s+([^\s]+)\s*$/i.exec(authorization);
    if (!match) return null;
    bearer = match[1];
  }
  if (bearer && apiKey && bearer !== apiKey) return null;
  return bearer ?? (apiKey && apiKey.trim() ? apiKey.trim() : null);
}

export function authenticateGatewayToken(
  headers: http.IncomingHttpHeaders,
  expectedToken: string,
): boolean {
  const presented = extractGatewayCredential(headers);
  if (presented === null) return false;
  return timingSafeTokenEquals(presented, expectedToken);
}

export function isOriginAllowed(origin: string | undefined, allowedOrigins?: string[]): boolean {
  if (!origin) return true; // Direct non-browser CLI calls
  if (allowedOrigins && allowedOrigins.includes(origin)) return true;
  // Safe localhost and desktop embedded origins
  if (
    /^https?:\/\/localhost(:\d+)?$/.test(origin) ||
    /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin) ||
    origin === "tauri://localhost" ||
    origin === "http://tauri.localhost"
  ) {
    return true;
  }
  return false;
}

export interface ParsedHost {
  hostname: string;
  port?: string;
}

export function normalizeHostname(hostname: string): string {
  let normalized = hostname.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (isIP(normalized) === 6) {
    try {
      normalized = new URL(`http://[${normalized}]`).hostname.replace(/^\[|\]$/g, "");
    } catch {
      // Keep the original value; the caller will reject it if it is not allowlisted.
    }
  }
  return isIP(normalized) === 4 ? normalized : normalized.replace(/\.$/, "");
}

export function parseHostAuthority(value: unknown): ParsedHost | null {
  if (typeof value !== "string" || !value || /[\s/@?#\\]/.test(value)) return null;
  try {
    const authority = isIP(value) === 6 ? `[${value}]` : value;
    const parsed = new URL(`http://${authority}`);
    if (!parsed.hostname || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    return {
      hostname: normalizeHostname(parsed.hostname),
      port: parsed.port || undefined,
    };
  } catch {
    return null;
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (normalized === "localhost" || normalized === "::1") return true;
  if (isIP(normalized) === 4) return normalized.startsWith("127.");
  return normalized.startsWith("::ffff:127.") || normalized === "::ffff:7f00:1";
}

export function isLocalBinding(host: string): boolean {
  return isLoopbackHostname(host);
}

export function isHostAllowed(
  hostHeader: string | undefined,
  bindHost: string,
  allowedHosts: ParsedHost[],
): boolean {
  const presented = parseHostAuthority(hostHeader);
  if (!presented) return false;
  if (isLocalBinding(bindHost) && isLoopbackHostname(presented.hostname)) return true;
  const bindAddress = parseHostAuthority(bindHost);
  const trustedHosts = bindAddress && bindAddress.hostname !== "0.0.0.0" && bindAddress.hostname !== "::"
    ? [...allowedHosts, bindAddress]
    : allowedHosts;
  return trustedHosts.some((allowed) =>
    allowed.hostname === presented.hostname &&
    (allowed.port === undefined || allowed.port === (presented.port || "80"))
  );
}

const HEADER_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SENSITIVE_SINGLETON_HEADERS = new Set([
  "host",
  "authorization",
  "x-api-key",
  "origin",
  "x-dirgha-tenant",
  "x-dirgha-team",
]);

/**
 * Validates raw HTTP framing before any handler runs. Rejects request
 * smuggling vectors: duplicate/conflicting Content-Length, Content-Length with
 * Transfer-Encoding, non-chunked Transfer-Encoding, duplicate security headers,
 * and CR/LF/NUL characters in names or values.
 */
export function validateRequestFraming(req: http.IncomingMessage): void {
  const rawHeaders = req.rawHeaders ?? [];
  if (rawHeaders.length % 2 !== 0) {
    throw new RequestRejectedError(400, "MalformedHeaders", "Request headers are malformed.");
  }
  const counts = new Map<string, number>();
  let contentLength: number | undefined;
  let hasTransferEncoding = false;

  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (typeof name !== "string" || typeof value !== "string" || !HEADER_NAME_TOKEN.test(name)) {
      throw new RequestRejectedError(400, "MalformedHeaders", "Request headers are malformed.");
    }
    if (/[\r\n\0]/.test(value)) {
      throw new RequestRejectedError(400, "HeaderInjection", "Request headers contain forbidden control characters.");
    }
    const lower = name.toLowerCase();
    const count = (counts.get(lower) ?? 0) + 1;
    counts.set(lower, count);
    if (SENSITIVE_SINGLETON_HEADERS.has(lower) && count > 1) {
      throw new RequestRejectedError(400, "DuplicateHeader", `Duplicate ${lower} header rejected.`);
    }

    if (lower === "content-length") {
      if (count > 1 || !/^\d{1,16}$/.test(value.trim())) {
        throw new RequestRejectedError(400, "InvalidContentLength", "Conflicting Content-Length headers rejected.");
      }
      contentLength = Number(value.trim());
      if (!Number.isSafeInteger(contentLength)) {
        throw new RequestRejectedError(400, "InvalidContentLength", "Content-Length is out of range.");
      }
    } else if (lower === "transfer-encoding") {
      if (count > 1 || value.trim().toLowerCase() !== "chunked") {
        throw new RequestRejectedError(400, "InvalidTransferEncoding", "Only a single chunked Transfer-Encoding is accepted.");
      }
      hasTransferEncoding = true;
    }
  }

  if (hasTransferEncoding && contentLength !== undefined) {
    throw new RequestRejectedError(400, "SmugglingAttempt", "Content-Length with Transfer-Encoding is rejected.");
  }
  if (contentLength !== undefined && contentLength > DEFAULT_MAX_BODY_BYTES) {
    throw new RequestRejectedError(413, "PayloadTooLarge", "Request payload exceeds the 10 MB limit.");
  }
}

function parseIpv4(hostname: string): number[] | null {
  if (isIP(hostname) !== 4) return null;
  const parts = hostname.split(".").map((part) => Number(part));
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : null;
}

function isPrivateIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (octets[2] === 0 || octets[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && octets[2] === 100) return true;
  if (a === 203 && b === 0 && octets[2] === 113) return true;
  if (a >= 224) return true; // multicast/reserved/broadcast
  return false;
}

function parseIpv6MappedIpv4(hostname: string): number[] | null {
  const prefix = "::ffff:";
  if (!hostname.startsWith(prefix)) return null;
  const rest = hostname.slice(prefix.length);
  if (rest.includes(".")) return parseIpv4(rest);
  const groups = rest.split(":");
  if (groups.length !== 2) return null;
  const high = parseInt(groups[0], 16);
  const low = parseInt(groups[1], 16);
  if (!Number.isInteger(high) || !Number.isInteger(low) || high < 0 || high > 0xffff || low < 0 || low > 0xffff) {
    return null;
  }
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
}

export function isPrivateNetworkHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  const ipv4 = parseIpv4(normalized);
  if (ipv4) return isPrivateIpv4(ipv4);
  const ipVersion = isIP(normalized);
  if (ipVersion === 6) {
    if (normalized === "::" || normalized === "::1") return true;
    const mappedOctets = parseIpv6MappedIpv4(normalized);
    if (mappedOctets) return isPrivateIpv4(mappedOctets);
    const firstHextet = parseInt(normalized.split(":")[0] || "0", 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  // Single-label hostnames (e.g. "metadata") are internal by convention.
  if (!normalized.includes(".")) return normalized !== "localhost";
  return false;
}

export interface UpstreamUrlOptions {
  /** Allow private/link-local upstream hosts (off by default). */
  allowPrivateNetwork?: boolean;
  /** Allow plain HTTP for loopback test/local upstreams (on by default). */
  allowHttpLoopback?: boolean;
}

/**
 * Validates an upstream base URL: HTTPS for non-loopback hosts, no embedded
 * credentials, no query/fragment, and no private/reserved IP literals unless
 * explicitly allowed. Loopback HTTP remains available for local test upstreams.
 */
export function validateUpstreamBaseUrl(raw: string, options: UpstreamUrlOptions = {}): URL {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new UpstreamUrlError("InvalidUrl", "Upstream base URL is required.");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UpstreamUrlError("InvalidUrl", "Upstream base URL is not a valid URL.");
  }
  if (url.username || url.password) {
    throw new UpstreamUrlError("UserInfoRejected", "Upstream base URL must not contain credentials.");
  }
  if (url.search || url.hash) {
    throw new UpstreamUrlError("QueryRejected", "Upstream base URL must not contain a query or fragment.");
  }
  const loopback = isLoopbackHostname(url.hostname);
  if (url.protocol !== "https:") {
    const httpLoopbackAllowed = options.allowHttpLoopback !== false && url.protocol === "http:" && loopback;
    if (!httpLoopbackAllowed) {
      throw new UpstreamUrlError("InsecureProtocol", "Upstream base URL must use https (plain http is allowed only for loopback).");
    }
  }
  if (!loopback && !options.allowPrivateNetwork && isPrivateNetworkHost(url.hostname)) {
    throw new UpstreamUrlError("PrivateNetworkRejected", "Upstream base URL resolves to a private or reserved address.");
  }
  return url;
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type HostLookup = (hostname: string) => Promise<ResolvedAddress[]>;

export async function defaultHostLookup(hostname: string): Promise<ResolvedAddress[]> {
  const dns = await import("node:dns/promises");
  return dns.lookup(hostname, { all: true, verbatim: true });
}

/**
 * Resolves a non-literal upstream hostname and rejects any private/reserved
 * answer. Returns the validated addresses so callers can pin the connection
 * and avoid a second, different DNS answer (rebinding).
 */
export async function resolveAndValidateUpstreamHost(
  url: URL,
  options: UpstreamUrlOptions = {},
  lookup: HostLookup = defaultHostLookup,
): Promise<ResolvedAddress[]> {
  const hostname = normalizeHostname(url.hostname);
  if (isIP(hostname) || hostname === "localhost") {
    return [{ address: hostname, family: isIP(hostname) === 6 ? 6 : 4 }];
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(hostname);
  } catch {
    throw new UpstreamUrlError("DnsResolutionFailed", "Upstream host could not be resolved.");
  }
  if (!addresses.length) {
    throw new UpstreamUrlError("DnsResolutionFailed", "Upstream host resolved to no addresses.");
  }
  if (!options.allowPrivateNetwork) {
    for (const entry of addresses) {
      if (isPrivateNetworkHost(entry.address)) {
        throw new UpstreamUrlError("PrivateNetworkRejected", "Upstream host resolves to a private or reserved address.");
      }
    }
  }
  return addresses;
}
