/**
 * The provider's JSON Web Key Set, read once per login and cached briefly.
 *
 * Only RSA signing keys are kept: the desktop verifier supports RS256 (the
 * default for the enterprise providers this flow targets) and refuses any
 * other algorithm rather than guessing. A cache miss after a key rotation is
 * retried once by the caller via `keysFor(uri, {refresh: true})`.
 */

import { SsoError } from "./errors";
import type { HttpClient } from "./httpClient";

/** A JWK plus the key id `JsonWebKey` does not declare. */
export interface SigningJwk extends JsonWebKey {
  kid?: string;
}

export interface JwkCache {
  keysFor(uri: string, options?: { refresh?: boolean }): Promise<SigningJwk[]>;
  clear(): void;
}

export const JWKS_TTL_MS = 10 * 60_000;

function isRsaSigningKey(value: unknown): value is SigningJwk {
  if (!value || typeof value !== "object") return false;
  const key = value as SigningJwk;
  if (key.kty !== "RSA") return false;
  if (key.use !== undefined && key.use !== "sig") return false;
  if (key.alg !== undefined && key.alg !== "RS256") return false;
  return typeof key.n === "string" && typeof key.e === "string";
}

export async function fetchJwks(
  http: HttpClient,
  uri: string,
  timeoutMs?: number,
): Promise<SigningJwk[]> {
  const response = await http.send({
    url: uri,
    headers: { accept: "application/json" },
    timeoutMs,
  });
  if (!response.ok) {
    throw new SsoError("malformed_response", `JWKS returned HTTP ${response.status}`);
  }
  let document: { keys?: unknown };
  try {
    document = JSON.parse(response.body) as { keys?: unknown };
  } catch {
    throw new SsoError("malformed_response", "JWKS is not JSON");
  }
  const keys: SigningJwk[] = Array.isArray(document.keys)
    ? document.keys.filter(isRsaSigningKey)
    : [];
  if (keys.length === 0) {
    throw new SsoError("malformed_response", "JWKS has no RSA signing key");
  }
  return keys;
}

export function createJwksCache(
  http: HttpClient,
  options: { ttlMs?: number; clock?: () => number; timeoutMs?: number } = {},
): JwkCache {
  const ttlMs = options.ttlMs ?? JWKS_TTL_MS;
  const clock = options.clock ?? Date.now;
  const entries = new Map<string, { keys: SigningJwk[]; fetchedAt: number }>();

  return {
    async keysFor(uri, request = {}) {
      const cached = entries.get(uri);
      if (!request.refresh && cached && clock() - cached.fetchedAt < ttlMs) {
        return cached.keys;
      }
      const keys = await fetchJwks(http, uri, options.timeoutMs);
      entries.set(uri, { keys, fetchedAt: clock() });
      return keys;
    },
    clear() {
      entries.clear();
    },
  };
}
