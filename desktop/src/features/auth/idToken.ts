/**
 * ID token decoding, signature verification and claim checks.
 *
 * The signature is verified with Web Crypto against the provider's JWKS, and
 * RS256 is the only accepted algorithm — `none`, HS256 keyed with the client
 * id, and anything unrecognised are refused. Claims are checked against the
 * request that started the flow: issuer, audience, expiry and the nonce this
 * client minted, which is what makes a replayed or injected token fail.
 */

import {
  type SsoErrorCode,
  SsoError,
  safeLabel,
} from "./errors";
import type { SigningJwk } from "./jwks";
import { secureEqual } from "./pkce";

export interface IdTokenHeader {
  alg: string;
  kid?: string;
  typ?: string;
}

export interface IdTokenClaims {
  iss: string;
  aud: string | string[];
  sub: string;
  exp: number;
  iat?: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  [claim: string]: unknown;
}

export interface DecodedIdToken {
  header: IdTokenHeader;
  claims: IdTokenClaims;
  signingInput: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> {
  const padded = segment.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function decodeJson(segment: string): Record<string, unknown> {
  const text = new TextDecoder().decode(decodeBase64Url(segment));
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function decodeIdToken(token: string): DecodedIdToken {
  const segments = token.split(".");
  if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
    throw new SsoError("malformed_response", "ID token is not a compact JWS");
  }
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = decodeJson(segments[0]);
    claims = decodeJson(segments[1]);
  } catch {
    throw new SsoError("malformed_response", "ID token segments are not JSON");
  }
  if (typeof header.alg !== "string") {
    throw new SsoError("malformed_response", "ID token has no algorithm");
  }
  return {
    header: {
      alg: header.alg,
      kid: typeof header.kid === "string" ? header.kid : undefined,
      typ: typeof header.typ === "string" ? header.typ : undefined,
    },
    claims: claims as IdTokenClaims,
    signingInput: new TextEncoder().encode(`${segments[0]}.${segments[1]}`),
    signature: decodeBase64Url(segments[2]),
  };
}

const VERIFY_ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;
export const SUPPORTED_ID_TOKEN_ALGORITHM = "RS256";

export async function verifyIdTokenSignature(
  decoded: DecodedIdToken,
  keys: readonly SigningJwk[],
  subtle: SubtleCrypto | undefined = (globalThis as { crypto?: Crypto }).crypto
    ?.subtle,
): Promise<void> {
  if (decoded.header.alg !== SUPPORTED_ID_TOKEN_ALGORITHM) {
    throw new SsoError(
      "unsupported",
      `ID token algorithm ${safeLabel(decoded.header.alg) ?? "unknown"} is not accepted`,
    );
  }
  if (!subtle) {
    throw new SsoError("unsupported", "no signature verifier in this runtime");
  }
  const candidates = decoded.header.kid
    ? keys.filter((key) => key.kid === decoded.header.kid)
    : keys;
  if (candidates.length === 0) {
    throw new SsoError("signature_invalid", "no key matches the ID token");
  }
  for (const candidate of candidates) {
    try {
      const key = await subtle.importKey("jwk", candidate, VERIFY_ALGORITHM, false, [
        "verify",
      ]);
      const valid = await subtle.verify(
        VERIFY_ALGORITHM.name,
        key,
        decoded.signature,
        decoded.signingInput,
      );
      if (valid) return;
    } catch {
      // Try the next key; an import failure is not an accepted signature.
    }
  }
  throw new SsoError("signature_invalid", "ID token signature did not verify");
}

export interface IdTokenExpectations {
  issuer: string;
  clientId: string;
  nonce: string;
  nowMs: number;
  clockSkewMs?: number;
}

function claimError(code: SsoErrorCode, detail: string): SsoError {
  return new SsoError(code, detail);
}

function audienceMatches(claims: IdTokenClaims, clientId: string): boolean {
  const audience = claims.aud;
  if (typeof audience === "string") return secureEqual(audience, clientId);
  if (Array.isArray(audience)) {
    if (!audience.includes(clientId)) return false;
    const authorizedParty = claims.azp;
    return typeof authorizedParty !== "string" || authorizedParty === clientId;
  }
  return false;
}

export function validateIdTokenClaims(
  claims: IdTokenClaims,
  expectations: IdTokenExpectations,
): void {
  const skewMs = expectations.clockSkewMs ?? 60_000;
  if (typeof claims.iss !== "string" || !claims.iss) {
    throw claimError("malformed_response", "ID token has no issuer");
  }
  if (claims.iss.replace(/\/+$/, "") !== expectations.issuer.replace(/\/+$/, "")) {
    throw claimError("issuer_mismatch", "ID token names another issuer");
  }
  if (!audienceMatches(claims, expectations.clientId)) {
    throw claimError("audience_mismatch", "ID token is for another client");
  }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    throw claimError("malformed_response", "ID token has no expiry");
  }
  if (expectations.nowMs - skewMs >= claims.exp * 1000) {
    throw claimError("token_expired", "ID token has expired");
  }
  if (typeof claims.nonce !== "string" || !claims.nonce) {
    throw claimError("nonce_mismatch", "ID token has no nonce");
  }
  if (!secureEqual(claims.nonce, expectations.nonce)) {
    throw claimError("nonce_mismatch", "ID token nonce did not match");
  }
  if (typeof claims.sub !== "string" || !claims.sub) {
    throw claimError("malformed_response", "ID token has no subject");
  }
}
