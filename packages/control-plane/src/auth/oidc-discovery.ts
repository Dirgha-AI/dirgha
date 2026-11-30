/**
 * Discovery and JWKS: the two documents that make a relying party generic.
 *
 * The discovery document is cached for `OIDC_DISCOVERY_TTL_SECONDS` and served
 * stale for a bounded window when a refresh fails, so a blip at the IdP does
 * not turn every sign-in into an error. JWKS is cached too, and a token whose
 * `kid` is not in the cache forces exactly one refetch, rate-limited, so a
 * rotated key costs one extra round trip and an attacker cannot make us fetch
 * in a loop.
 */

import { createPublicKey, type KeyObject } from "node:crypto";
import type { ApiError } from "../http/errors.ts";
import { ApiError as ApiErrorClass } from "../http/errors.ts";
import { discoveryUrlFor, oidcEnabled, type OidcConfig } from "./oidc-config.ts";

const FETCH_TIMEOUT_MS = 10_000;
/** A stale document is better than a failed sign-in, but only for so long. */
const STALE_GRACE_MS = 60 * 60 * 1000;
/** At most this many forced JWKS refetches per window, whichever `kid` arrives. */
const JWKS_REFRESH_WINDOW_MS = 60_000;
const JWKS_REFRESH_LIMIT = 3;

export const SIGNING_ALGS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

export type SigningAlg = (typeof SIGNING_ALGS)[number];

export function isSigningAlg(value: unknown): value is SigningAlg {
  return typeof value === "string" && (SIGNING_ALGS as readonly string[]).includes(value);
}

export interface OidcDiscovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  endSessionEndpoint: string | null;
  backchannelLogoutSupported: boolean;
  backchannelLogoutSessionSupported: boolean;
  /** Advertised ID-token algorithms; empty means "not advertised". */
  signingAlgs: string[];
  tokenAuthMethods: string[];
  scopesSupported: string[];
}

interface RawJwk {
  kid?: unknown;
  kty?: unknown;
  alg?: unknown;
  use?: unknown;
  [key: string]: unknown;
}

interface Cached<T> {
  value: T;
  fetchedAtMs: number;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Loopback over plain HTTP is allowed so the documented local Keycloak proof works. */
export function isAcceptableEndpoint(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
}

function unavailable(label: string, detail?: unknown): ApiError {
  return new ApiErrorClass(502, "oidc_provider_unavailable", label, detail);
}

async function fetchJson(url: string, label: string): Promise<unknown> {
  if (!isAcceptableEndpoint(url)) {
    throw unavailable(`${label} is not an https or loopback URL`, { url });
  }
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    throw unavailable(`${label} is unreachable (${reason})`);
  }
  const body = await response.text();
  if (!response.ok) {
    throw unavailable(`${label} returned HTTP ${response.status}`);
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw unavailable(`${label} returned a non-JSON document`);
  }
}

/** Validate a discovery document into the shape the rest of the slice uses. */
export function parseDiscovery(raw: unknown, expectedIssuer: string | null): OidcDiscovery {
  const doc = record(raw);
  const issuer = text(doc.issuer);
  const authorizationEndpoint = text(doc.authorization_endpoint);
  const tokenEndpoint = text(doc.token_endpoint);
  const jwksUri = text(doc.jwks_uri);
  const missing = [
    issuer ? null : "issuer",
    authorizationEndpoint ? null : "authorization_endpoint",
    tokenEndpoint ? null : "token_endpoint",
    jwksUri ? null : "jwks_uri",
  ].filter((field): field is string => field !== null);
  if (missing.length > 0) {
    throw unavailable(`The discovery document is missing ${missing.join(", ")}`);
  }
  if (expectedIssuer !== null && issuer !== expectedIssuer) {
    // A discovery document that names a different issuer is a misconfiguration
    // at best and a redirect of trust at worst.
    throw unavailable("The discovery document names a different issuer than OIDC_ISSUER_URL", {
      expected: expectedIssuer,
      discovered: issuer,
    });
  }
  for (const [label, value] of [
    ["authorization_endpoint", authorizationEndpoint],
    ["token_endpoint", tokenEndpoint],
    ["jwks_uri", jwksUri],
  ] as const) {
    if (!isAcceptableEndpoint(value as string)) {
      throw unavailable(`The discovery document advertises an unusable ${label}`, { url: value });
    }
  }
  return {
    issuer: issuer as string,
    authorizationEndpoint: authorizationEndpoint as string,
    tokenEndpoint: tokenEndpoint as string,
    jwksUri: jwksUri as string,
    userinfoEndpoint: text(doc.userinfo_endpoint) ?? null,
    endSessionEndpoint: text(doc.end_session_endpoint) ?? null,
    backchannelLogoutSupported: doc.backchannel_logout_supported === true,
    backchannelLogoutSessionSupported: doc.backchannel_logout_session_supported === true,
    signingAlgs: stringList(doc.id_token_signing_alg_values_supported),
    tokenAuthMethods: stringList(doc.token_endpoint_auth_methods_supported),
    scopesSupported: stringList(doc.scopes_supported),
  };
}

export class OidcProvider {
  readonly config: OidcConfig;
  private discoveryCache: Cached<OidcDiscovery> | null = null;
  private discoveryInflight: Promise<OidcDiscovery> | null = null;
  private jwksCache: Cached<Map<string, KeyObject>> | null = null;
  private jwksInflight: Promise<Map<string, KeyObject>> | null = null;
  private forcedRefreshes: number[] = [];

  constructor(config: OidcConfig) {
    this.config = config;
  }

  get enabled(): boolean {
    return oidcEnabled(this.config);
  }

  private requireEnabled(): void {
    if (!this.enabled) {
      throw new ApiErrorClass(404, "not_found", "The OIDC provider is not configured on this deployment");
    }
  }

  /** Cached discovery document, refreshed past its TTL, stale-tolerant on failure. */
  async discovery(nowMs: number): Promise<OidcDiscovery> {
    this.requireEnabled();
    const cached = this.discoveryCache;
    if (cached && nowMs - cached.fetchedAtMs < this.config.discoveryTtlSeconds * 1000) {
      return cached.value;
    }
    if (this.discoveryInflight) return this.discoveryInflight;

    const url = discoveryUrlFor(this.config);
    if (!url) throw unavailable("No OIDC discovery URL is configured");

    const pending = (async () => {
      try {
        const document = parseDiscovery(await fetchJson(url, "The OIDC discovery document"), this.config.issuerUrl);
        this.discoveryCache = { value: document, fetchedAtMs: nowMs };
        return document;
      } catch (error) {
        if (cached && nowMs - cached.fetchedAtMs < STALE_GRACE_MS) {
          console.error(`[oidc] serving a stale discovery document: ${error instanceof Error ? error.message : String(error)}`);
          return cached.value;
        }
        throw error;
      } finally {
        this.discoveryInflight = null;
      }
    })();
    this.discoveryInflight = pending;
    return pending;
  }

  private parseJwks(raw: unknown, jwksUri: string): Map<string, KeyObject> {
    const keys = Array.isArray(record(raw).keys) ? (record(raw).keys as RawJwk[]) : [];
    const parsed = new Map<string, KeyObject>();
    keys.forEach((entry, index) => {
      const kid = text(entry.kid) ?? `#${index}`;
      if (entry.use !== undefined && entry.use !== "sig") return;
      try {
        parsed.set(kid, createPublicKey({ key: entry as never, format: "jwk" }));
      } catch (error) {
        console.error(`[oidc] ignoring unusable JWK "${kid}": ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    if (parsed.size === 0) {
      throw unavailable("The provider's JWKS holds no usable signing key", { jwksUri });
    }
    return parsed;
  }

  private async jwks(nowMs: number, force: boolean): Promise<Map<string, KeyObject>> {
    const cached = this.jwksCache;
    const ttlMs = Math.max(this.config.discoveryTtlSeconds * 1000, JWKS_REFRESH_WINDOW_MS);
    if (!force && cached && nowMs - cached.fetchedAtMs < ttlMs) return cached.value;
    if (this.jwksInflight) return this.jwksInflight;

    const pending = (async () => {
      try {
        const document = await this.discovery(nowMs);
        const keys = this.parseJwks(await fetchJson(document.jwksUri, "The provider's JWKS"), document.jwksUri);
        this.jwksCache = { value: keys, fetchedAtMs: nowMs };
        return keys;
      } catch (error) {
        if (cached) return cached.value;
        throw error;
      } finally {
        this.jwksInflight = null;
      }
    })();
    this.jwksInflight = pending;
    return pending;
  }

  /**
   * The key a token names. An unknown `kid` refetches once — the key may have
   * rotated — and the refetch budget is bounded so a caller cannot drive it.
   */
  async signingKey(kid: string | undefined, nowMs: number): Promise<KeyObject> {
    const cached = await this.jwks(nowMs, false);
    if (kid !== undefined) {
      const hit = cached.get(kid);
      if (hit) return hit;
    }

    const recent = this.forcedRefreshes.filter((at) => nowMs - at < JWKS_REFRESH_WINDOW_MS);
    if (recent.length >= JWKS_REFRESH_LIMIT) {
      this.forcedRefreshes = recent;
      throw new ApiErrorClass(401, "oidc_token_invalid", "The ID token is signed with an unknown key", { kid });
    }
    recent.push(nowMs);
    this.forcedRefreshes = recent;

    const refreshed = await this.jwks(nowMs, true);
    const found = kid === undefined ? undefined : refreshed.get(kid);
    if (!found) {
      throw new ApiErrorClass(401, "oidc_token_invalid", "The ID token is signed with an unknown key", { kid });
    }
    return found;
  }
}
