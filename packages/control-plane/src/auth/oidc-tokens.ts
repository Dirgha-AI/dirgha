/**
 * ID-token and logout-token verification.
 *
 * A JWS is checked with `node:crypto` against a key from the provider's JWKS;
 * nothing about the payload is trusted before the signature verifies. The
 * symmetric algorithms are refused outright: a third-party IdP that signs with
 * a shared secret would let anyone holding that secret mint identities.
 */

import { constants, createVerify, verify as cryptoVerify } from "node:crypto";
import { ApiError } from "../http/errors.ts";
import { isSigningAlg, type OidcDiscovery, type OidcProvider, type SigningAlg } from "./oidc-discovery.ts";

/** Tolerated clock difference between us and the IdP. */
export const CLOCK_SKEW_SECONDS = 60;
const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_SUBJECT_LENGTH = 255;

export const BACKCHANNEL_LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";

export interface IdTokenClaims {
  iss: string;
  sub: string;
  aud: string[];
  azp?: string;
  exp: number;
  iat: number;
  nonce?: string;
  email?: string;
  email_verified?: unknown;
  name?: string;
  preferred_username?: string;
  picture?: string;
  /** Every other claim, including the configured group claim. */
  [claim: string]: unknown;
}

export interface LogoutTokenClaims {
  iss: string;
  sub?: string;
  sid?: string;
  aud: string[];
  iat: number;
  jti: string;
  events: Record<string, unknown>;
  [claim: string]: unknown;
}

interface DecodedJws {
  alg: SigningAlg;
  kid: string | undefined;
  payload: Record<string, unknown>;
  signingInput: Buffer;
  signature: Buffer;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function invalid(reason: string, details?: unknown): ApiError {
  return new ApiError(401, "oidc_token_invalid", reason, details);
}

function decodeJsonSegment(segment: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
  } catch {
    throw invalid(`The ID token ${label} is not valid base64url JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalid(`The ID token ${label} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export function decodeJws(token: string): DecodedJws {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_BYTES) {
    throw invalid("The ID token is missing or malformed");
  }
  const parts = token.split(".");
  if (parts.length !== 3) throw invalid("The ID token is not a compact JWS");
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
  const header = decodeJsonSegment(encodedHeader, "header");
  const payload = decodeJsonSegment(encodedPayload, "payload");

  const alg = header.alg;
  if (alg === "none") throw invalid("Unsigned tokens are not accepted");
  if (!isSigningAlg(alg)) throw invalid("The ID token is signed with an unsupported algorithm", { alg: alg ?? null });
  const kid = typeof header.kid === "string" && header.kid.length > 0 ? header.kid : undefined;
  if (header.crit !== undefined) throw invalid("The ID token carries unsupported critical headers");

  return {
    alg,
    kid,
    payload,
    signingInput: Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii"),
    signature: Buffer.from(encodedSignature, "base64url"),
  };
}

function signatureIsValid(decoded: DecodedJws, key: Parameters<typeof cryptoVerify>[2]): boolean {
  const digest: Record<SigningAlg, string | null> = {
    RS256: "sha256",
    RS384: "sha384",
    RS512: "sha512",
    PS256: "sha256",
    PS384: "sha384",
    PS512: "sha512",
    ES256: "sha256",
    ES384: "sha384",
    ES512: "sha512",
    EdDSA: null,
  };
  const hash = digest[decoded.alg];

  if (decoded.alg === "EdDSA") {
    return cryptoVerify(null, decoded.signingInput, key, decoded.signature);
  }
  if (decoded.alg.startsWith("PS")) {
    return cryptoVerify(
      hash as string,
      decoded.signingInput,
      { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } as never,
      decoded.signature,
    );
  }
  if (decoded.alg.startsWith("ES")) {
    return cryptoVerify(
      hash as string,
      decoded.signingInput,
      { key, dsaEncoding: "ieee-p1363" } as never,
      decoded.signature,
    );
  }
  const verifier = createVerify(hash as string);
  verifier.update(decoded.signingInput);
  return verifier.verify(key, decoded.signature);
}

/** Verify the JWS and return its claims, or throw a 401 that says why. */
async function verifyJws(
  token: string,
  provider: OidcProvider,
  discovery: OidcDiscovery,
  nowMs: number,
): Promise<{ claims: Record<string, unknown>; decoded: DecodedJws }> {
  const decoded = decodeJws(token);
  if (discovery.signingAlgs.length > 0 && !discovery.signingAlgs.includes(decoded.alg)) {
    throw invalid("The ID token algorithm is not advertised by the provider", { alg: decoded.alg });
  }
  const key = await provider.signingKey(decoded.kid, nowMs);
  if (!signatureIsValid(decoded, key)) {
    throw invalid("The ID token signature does not verify against the provider's published key");
  }
  return { claims: decoded.payload, decoded };
}

function audienceOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
  return [];
}

function numericDate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * A verified ID token: signature, issuer, audience, freshness and nonce are all
 * checked before this is returned.
 */
export async function verifyIdToken(input: {
  token: string;
  provider: OidcProvider;
  discovery: OidcDiscovery;
  clientId: string;
  nonce: string;
  nowMs: number;
}): Promise<IdTokenClaims> {
  const { claims } = await verifyJws(input.token, input.provider, input.discovery, input.nowMs);

  if (claims.iss !== input.discovery.issuer) throw invalid("The ID token issuer does not match the provider");
  const aud = audienceOf(claims.aud);
  if (aud.length === 0 || !aud.includes(input.clientId)) throw invalid("The ID token audience is not this client");
  if (aud.length > 1 && claims.azp !== input.clientId) {
    throw invalid("The ID token has several audiences but is not authorised for this client");
  }

  const nowSeconds = Math.floor(input.nowMs / 1000);
  const exp = numericDate(claims.exp);
  const iat = numericDate(claims.iat);
  const nbf = numericDate(claims.nbf);
  if (exp === undefined) throw invalid("The ID token has no expiry");
  if (exp + CLOCK_SKEW_SECONDS <= nowSeconds) throw invalid("The ID token has expired");
  if (iat === undefined) throw invalid("The ID token has no issued-at time");
  if (iat - CLOCK_SKEW_SECONDS > nowSeconds) throw invalid("The ID token was issued in the future");
  if (nbf !== undefined && nbf - CLOCK_SKEW_SECONDS > nowSeconds) {
    throw invalid("The ID token is not valid yet");
  }

  const sub = claims.sub;
  if (typeof sub !== "string" || sub.length === 0 || sub.length > MAX_SUBJECT_LENGTH) {
    throw invalid("The ID token has no usable subject");
  }
  if (typeof claims.nonce !== "string" || claims.nonce !== input.nonce) {
    throw invalid("The ID token nonce does not match this sign-in attempt");
  }

  return { ...claims, aud, sub } as IdTokenClaims;
}

/**
 * Group claims arrive as an array (Keycloak, Okta, Entra `groups`), or as a
 * delimited string from providers configured that way.
 */
export function readGroups(claims: Record<string, unknown>, claimName: string): string[] {
  const raw = claims[claimName];
  if (Array.isArray(raw)) {
    return raw.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return [];
}

/** The verification claim must be positively true: absent is not the same as true. */
export function emailIsVerified(claims: Record<string, unknown>, claimName = "email_verified"): boolean {
  const value = claims[claimName];
  return value === true || value === "true";
}

/**
 * A logout token (OIDC Back-Channel Logout 1.0 §2.6): signed, addressed to us,
 * carrying the logout event and a `sub` or `sid`, and — unlike an ID token —
 * carrying no `nonce` and no `exp`.
 */
export async function verifyLogoutToken(input: {
  token: string;
  provider: OidcProvider;
  discovery: OidcDiscovery;
  clientId: string;
  nowMs: number;
}): Promise<LogoutTokenClaims> {
  const { claims } = await verifyJws(input.token, input.provider, input.discovery, input.nowMs);

  if (claims.iss !== input.discovery.issuer) throw invalid("The logout token issuer does not match the provider");
  const aud = audienceOf(claims.aud);
  if (aud.length === 0 || !aud.includes(input.clientId)) throw invalid("The logout token audience is not this client");
  if (claims.nonce !== undefined) throw invalid("A logout token must not carry a nonce");
  if (typeof claims.exp === "number") throw invalid("A logout token must not carry an expiry");
  if (typeof claims.jti !== "string" || claims.jti.length === 0) throw invalid("The logout token has no jti");
  if (!record(claims.events)[BACKCHANNEL_LOGOUT_EVENT]) throw invalid("The logout token carries no back-channel logout event");

  const sid = typeof claims.sid === "string" && claims.sid.length > 0 ? claims.sid : undefined;
  const sub = typeof claims.sub === "string" && claims.sub.length > 0 ? claims.sub : undefined;
  if (!sid && !sub) throw invalid("The logout token identifies neither a session nor a subject");

  const iat = numericDate(claims.iat);
  const nowSeconds = Math.floor(input.nowMs / 1000);
  if (iat === undefined) throw invalid("The logout token has no issued-at time");
  if (iat - CLOCK_SKEW_SECONDS > nowSeconds) throw invalid("The logout token was issued in the future");

  return { ...(claims as unknown as LogoutTokenClaims), aud, ...(sid ? { sid } : {}), ...(sub ? { sub } : {}) };
}
