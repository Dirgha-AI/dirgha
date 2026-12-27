/**
 * WebAuthn (passkey) sign-in and step-up for the control plane.
 *
 * Two ceremonies share one verifier: passkey sign-in (`purpose: "login"`,
 * discoverable or email-bound credentials) and approval step-up
 * (`purpose: "step_up"`), plus enrolment (`purpose: "register"`). A credential
 * is a P-256 ES256 keypair; the server stores only the public key, the
 * algorithm and the signature counter. Passkey sign-in issues the same session
 * cookie + CSRF token as password login, counts failures toward the login
 * lockout buckets, and records `auth.passkey.login` in each workspace the user
 * belongs to. Recovery is the existing password (+ TOTP) login followed by
 * self-service revocation and re-enrolment; a user can hold up to 10 passkeys.
 *
 * What is checked on every assertion, fail closed at each step:
 *
 * - the challenge inside `clientDataJSON` is a server-issued, single-use
 *   challenge for this user and this purpose (`webauthn_challenges`), still
 *   inside its TTL, and it is spent before the signature is examined;
 * - `clientDataJSON.type` is the expected ceremony and its `origin` is one of
 *   the configured origins (exact string match);
 * - `authenticatorData.rpIdHash` is SHA-256 of the configured RP id and the
 *   user-presence flag is set;
 * - the credential id names a credential stored for the deciding user only;
 * - the ES256 signature over `authenticatorData || SHA-256(clientDataJSON)`
 *   verifies against the stored public key;
 * - the signature counter never goes backwards once it has advanced.
 *
 * Only the public key (SPKI DER, base64url), the algorithm and the signature
 * counter are stored. No secret ever leaves the authenticator.
 *
 * What this is not: attestation is accepted only as `fmt: "none"` and the
 * attestation statement is never validated, so the server learns nothing about
 * which authenticator model was used. User presence is always required and user
 * verification (biometric or PIN) is required too unless the deployment sets
 * `DIRGHA_WEBAUTHN_REQUIRE_USER_VERIFICATION=0`. Nothing here is a statement
 * about a browser or an authenticator having been exercised - the tests build
 * assertions with a real P-256 keypair in-process.
 *
 * Disabled by default (`DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1` turns it on), so an
 * existing deployment's routes and decision path are unchanged until an
 * operator opts in and configures an RP id plus at least one origin.
 */

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { approvalStepUpConfig } from "../approvals/step-up.ts";
import type { StepUpVerifier } from "../approvals/service.ts";
import { assertTotpStepUp, TOTP_STEP_UP_METHOD } from "../approvals/totp-stepup.ts";
import {
  DEFAULT_LOGIN_LOCKOUT,
  DEFAULT_WEBAUTHN_STEP_UP,
  type AppConfig,
  type LoginLockoutConfig,
  type WebAuthnStepUpConfig,
} from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { isRecord } from "../http/context.ts";
import { ApiError, badRequest, conflict, forbidden, notFound, tooManyRequests, unauthorized } from "../http/errors.ts";
import { requireCsrf, requireIdentity } from "../http/guards.ts";
import { SlidingWindowLimiter } from "../http/rate-limit.ts";
import type { Router } from "../http/router.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import type { Identity, UserRow } from "../types.ts";
import {
  emailLockoutKey,
  ipLockoutKey,
  type LockoutVerdict,
  type LoginLockout,
} from "./lockout.ts";
import { csrfCookie, issueSession, sessionCookie, userAgentOf } from "./sessions.ts";

/** The one method name this module verifies. */
export const WEBAUTHN_STEP_UP_METHOD = "webauthn";
/** ES256 is the only algorithm accepted: P-256 ECDSA over SHA-256. */
export const WEBAUTHN_ALG_ES256 = -7;
/** One credential set per account is bounded so a user cannot grow the table. */
export const MAX_WEBAUTHN_CREDENTIALS = 10;
const MAX_CLIENT_DATA_BYTES = 4096;
const MAX_ATTESTATION_BYTES = 8192;
const MAX_SIGNATURE_BYTES = 128;
const MIN_AUTHENTICATOR_DATA_BYTES = 37;

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL_DATA = 0x40;

export type WebAuthnChallengePurpose = "register" | "step_up" | "login";

export function webauthnStepUpConfig(config: AppConfig): WebAuthnStepUpConfig {
  return config.webauthnStepUp ?? DEFAULT_WEBAUTHN_STEP_UP;
}

// ── refusals ────────────────────────────────────────────────────────────────

export type WebAuthnStepUpReason =
  | "webauthn_not_configured"
  | "webauthn_assertion_malformed"
  | "webauthn_challenge_unknown"
  | "webauthn_challenge_expired"
  | "webauthn_client_data_invalid"
  | "webauthn_type_invalid"
  | "webauthn_origin_not_allowed"
  | "webauthn_rp_id_mismatch"
  | "webauthn_user_presence_missing"
  | "webauthn_user_verification_missing"
  | "webauthn_credential_unknown"
  | "webauthn_signature_invalid"
  | "webauthn_counter_regressed"
  | "webauthn_user_unknown";

const MESSAGES: Record<WebAuthnStepUpReason, string> = {
  webauthn_not_configured: "WebAuthn step-up is enabled but no relying party id or origin is configured",
  webauthn_assertion_malformed: "The WebAuthn assertion is malformed",
  webauthn_challenge_unknown: "The WebAuthn challenge is unknown or was already used",
  webauthn_challenge_expired: "The WebAuthn challenge has expired; request a new one",
  webauthn_client_data_invalid: "clientDataJSON is not the JSON object WebAuthn defines",
  webauthn_type_invalid: "The WebAuthn ceremony type does not match this operation",
  webauthn_origin_not_allowed: "The WebAuthn assertion was produced by an origin this deployment does not accept",
  webauthn_rp_id_mismatch: "The WebAuthn assertion is for a different relying party id",
  webauthn_user_presence_missing: "The authenticator did not report user presence",
  webauthn_user_verification_missing: "The authenticator did not report user verification (biometric or PIN) for this step-up",
  webauthn_credential_unknown: "No passkey with that credential id is registered to this account",
  webauthn_signature_invalid: "The WebAuthn signature does not verify against the registered public key",
  webauthn_counter_regressed: "The authenticator signature counter went backwards; the credential may be cloned",
  webauthn_user_unknown: "The passkey belongs to an account that no longer exists",
};

/** A refused assertion is `403 step_up_required` with the same shape as TOTP. */
export function webAuthnRefused(
  reason: WebAuthnStepUpReason,
  extra: Record<string, unknown> = {},
): ApiError {
  return new ApiError(403, "step_up_required", MESSAGES[reason], {
    reason,
    method: WEBAUTHN_STEP_UP_METHOD,
    ...extra,
  });
}

/** A refused passkey sign-in is `401 passkey_login_failed` with a named reason. */
export function webAuthnLoginRefused(
  reason: WebAuthnStepUpReason,
  extra: Record<string, unknown> = {},
): ApiError {
  return new ApiError(401, "passkey_login_failed", MESSAGES[reason], {
    reason,
    method: WEBAUTHN_STEP_UP_METHOD,
    ...extra,
  });
}

/** Feature off, or on without an RP id and origin: a configuration refusal, not a verdict. */
function webAuthnUnavailable(config: AppConfig): ApiError {
  const cfg = webauthnStepUpConfig(config);
  if (!cfg.enabled) {
    return new ApiError(
      503,
      "webauthn_disabled",
      "WebAuthn step-up is not enabled on this deployment (DIRGHA_WEBAUTHN_STEP_UP_ENABLED)",
    );
  }
  return new ApiError(503, "webauthn_not_configured", MESSAGES.webauthn_not_configured, {
    reason: "webauthn_not_configured",
  });
}

/** The configured relying party, or a 503 that names what is missing. */
export function requireWebAuthnConfig(config: AppConfig): WebAuthnStepUpConfig {
  const cfg = webauthnStepUpConfig(config);
  if (!cfg.enabled || !cfg.rpId || cfg.origins.length === 0) throw webAuthnUnavailable(config);
  return cfg;
}

function isConfigured(config: AppConfig): boolean {
  const cfg = webauthnStepUpConfig(config);
  return cfg.enabled && typeof cfg.rpId === "string" && cfg.rpId.length > 0 && cfg.origins.length > 0;
}

// ── base64url ───────────────────────────────────────────────────────────────

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Strict decode: only the URL-safe alphabet, no padding, non-empty. */
export function fromBase64Url(value: unknown): Buffer {
  if (typeof value !== "string" || value.length === 0 || !BASE64URL.test(value)) {
    throw webAuthnRefused("webauthn_assertion_malformed");
  }
  return Buffer.from(value, "base64url");
}

function toBase64Url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

function sha256(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

// ── minimal CBOR reader (definite lengths only) ─────────────────────────────
//
// The registration path needs exactly one value out of an attestation object:
// `authData`, a byte string inside a small map. A general CBOR library would be
// another dependency and another parser to trust; this reader accepts only what
// RFC 8949 says an attestation object may contain and refuses everything else
// (indefinite lengths, tags, floats, half values, duplicate map keys, trailing
// bytes), so it cannot be talked into misparsing.

class CborError extends Error {}

function cborDecode(input: Buffer): unknown {
  let offset = 0;

  const need = (count: number): void => {
    if (offset + count > input.length) throw new CborError("truncated");
  };

  const readLength = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) {
      need(1);
      const value = input[offset] as number;
      offset += 1;
      return value;
    }
    if (info === 25) {
      need(2);
      const value = input.readUInt16BE(offset);
      offset += 2;
      return value;
    }
    if (info === 26) {
      need(4);
      const value = input.readUInt32BE(offset);
      offset += 4;
      return value;
    }
    if (info === 27) {
      need(8);
      const value = input.readBigUInt64BE(offset);
      offset += 8;
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new CborError("length too large");
      return Number(value);
    }
    throw new CborError("indefinite or reserved length");
  };

  const readItem = (depth: number): unknown => {
    if (depth > 8) throw new CborError("nesting too deep");
    need(1);
    const initial = input[offset] as number;
    offset += 1;
    const major = initial >> 5;
    const info = initial & 0x1f;
    switch (major) {
      case 0:
        return readLength(info);
      case 1:
        return -1 - readLength(info);
      case 2: {
        const length = readLength(info);
        need(length);
        const value = Buffer.from(input.subarray(offset, offset + length));
        offset += length;
        return value;
      }
      case 3: {
        const length = readLength(info);
        need(length);
        const value = input.subarray(offset, offset + length).toString("utf8");
        offset += length;
        return value;
      }
      case 4: {
        const length = readLength(info);
        const items: unknown[] = [];
        for (let index = 0; index < length; index += 1) items.push(readItem(depth + 1));
        return items;
      }
      case 5: {
        const length = readLength(info);
        const map = new Map<unknown, unknown>();
        for (let index = 0; index < length; index += 1) {
          const key = readItem(depth + 1);
          if (typeof key !== "string" && typeof key !== "number") throw new CborError("unsupported map key");
          if (map.has(key)) throw new CborError("duplicate map key");
          map.set(key, readItem(depth + 1));
        }
        return map;
      }
      case 6:
        throw new CborError("tags are not accepted");
      default: {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        throw new CborError("unsupported simple value");
      }
    }
  };

  const value = readItem(0);
  if (offset !== input.length) throw new CborError("trailing bytes");
  return value;
}

// ── authenticator data ─────────────────────────────────────────────────────

export interface ParsedAuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  userPresent: boolean;
  userVerified: boolean;
  credentialId: string | null;
  coseKey: Map<unknown, unknown> | null;
}

export function parseAuthenticatorData(bytes: Buffer): ParsedAuthenticatorData {
  if (bytes.length < MIN_AUTHENTICATOR_DATA_BYTES) {
    throw webAuthnRefused("webauthn_assertion_malformed");
  }
  const rpIdHash = bytes.subarray(0, 32);
  const flags = bytes[32] as number;
  const signCount = bytes.readUInt32BE(33);
  const parsed: ParsedAuthenticatorData = {
    rpIdHash,
    flags,
    signCount,
    userPresent: (flags & FLAG_USER_PRESENT) !== 0,
    userVerified: (flags & FLAG_USER_VERIFIED) !== 0,
    credentialId: null,
    coseKey: null,
  };
  if ((flags & FLAG_ATTESTED_CREDENTIAL_DATA) === 0) return parsed;

  let offset = 37;
  if (bytes.length < offset + 18) throw webAuthnRefused("webauthn_assertion_malformed");
  offset += 16; // AAGUID; not used, never trusted
  const credentialIdLength = bytes.readUInt16BE(offset);
  offset += 2;
  if (credentialIdLength === 0 || credentialIdLength > 1023) {
    throw webAuthnRefused("webauthn_assertion_malformed");
  }
  if (bytes.length < offset + credentialIdLength) throw webAuthnRefused("webauthn_assertion_malformed");
  parsed.credentialId = toBase64Url(Buffer.from(bytes.subarray(offset, offset + credentialIdLength)));
  offset += credentialIdLength;
  try {
    const key = cborDecode(Buffer.from(bytes.subarray(offset)));
    if (!(key instanceof Map)) throw new CborError("COSE key is not a map");
    parsed.coseKey = key;
  } catch {
    throw webAuthnRefused("webauthn_assertion_malformed");
  }
  return parsed;
}

/**
 * COSE_Key (EC2, P-256, ES256) to a key object. Every field is required and
 * every other curve or algorithm is refused, so a credential cannot be enrolled
 * under a key type the assertion path would not verify.
 */
export function coseKeyToPublicKey(cose: Map<unknown, unknown>): KeyObject {
  const kty = cose.get(1);
  const alg = cose.get(3);
  const crv = cose.get(-1);
  const x = cose.get(-2);
  const y = cose.get(-3);
  if (kty !== 2 || alg !== WEBAUTHN_ALG_ES256 || crv !== 1) {
    throw badRequest("Only ES256 (P-256) WebAuthn credentials are accepted");
  }
  if (!(x instanceof Buffer) || !(y instanceof Buffer) || x.length !== 32 || y.length !== 32) {
    throw badRequest("The WebAuthn public key is not a 32-byte P-256 point");
  }
  try {
    return createPublicKey({
      key: { kty: "EC", crv: "P-256", x: toBase64Url(x), y: toBase64Url(y) },
      format: "jwk",
    });
  } catch {
    throw badRequest("The WebAuthn public key is not a valid P-256 point");
  }
}

// ── storage (slice-owned tables, like `auth/mfa.ts`) ────────────────────────

type Row = Record<string, unknown>;

export interface WebAuthnCredentialRow {
  id: string;
  userId: string;
  publicKeySpki: string;
  algorithm: number;
  signCount: number;
  label: string | null;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

export interface WebAuthnChallengeRow {
  tokenHash: string;
  userId: string;
  purpose: WebAuthnChallengePurpose;
  expiresAt: string;
  createdAt: string;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseTransports(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function toCredential(row: Row): WebAuthnCredentialRow {
  return {
    id: str(row.id),
    userId: str(row.user_id),
    publicKeySpki: str(row.public_key_spki),
    algorithm: Number(row.algorithm),
    signCount: Number(row.sign_count ?? 0),
    label: nullableStr(row.label),
    transports: parseTransports(str(row.transports)),
    createdAt: str(row.created_at),
    lastUsedAt: nullableStr(row.last_used_at),
  };
}

export function webauthnCredentials(repo: Repository, userId: string): WebAuthnCredentialRow[] {
  const rows = repo.db
    .prepare("SELECT * FROM webauthn_credentials WHERE user_id = ? ORDER BY created_at ASC")
    .all(userId) as Row[];
  return rows.map(toCredential);
}

export function webauthnCredential(repo: Repository, credentialId: string): WebAuthnCredentialRow | undefined {
  const row = repo.db.prepare("SELECT * FROM webauthn_credentials WHERE id = ?").get(credentialId) as Row | undefined;
  return row ? toCredential(row) : undefined;
}

export function insertWebAuthnCredential(input: {
  repo: Repository;
  userId: string;
  credentialId: string;
  publicKeySpki: string;
  signCount: number;
  label: string | null;
  transports: string[];
  nowIso: string;
}): WebAuthnCredentialRow {
  input.repo.db
    .prepare(
      `INSERT INTO webauthn_credentials
         (id, user_id, public_key_spki, algorithm, sign_count, label, transports, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(
      input.credentialId,
      input.userId,
      input.publicKeySpki,
      WEBAUTHN_ALG_ES256,
      input.signCount,
      input.label,
      JSON.stringify(input.transports),
      input.nowIso,
    );
  return webauthnCredential(input.repo, input.credentialId) as WebAuthnCredentialRow;
}

/** Scoped to the owner: a user can only remove their own credentials. */
export function deleteWebAuthnCredential(repo: Repository, userId: string, credentialId: string): boolean {
  const result = repo.db
    .prepare("DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ?")
    .run(credentialId, userId);
  return Number(result.changes) > 0;
}

function recordAssertion(repo: Repository, credentialId: string, signCount: number, at: string): void {
  repo.db
    .prepare("UPDATE webauthn_credentials SET sign_count = ?, last_used_at = ? WHERE id = ?")
    .run(signCount, at, credentialId);
}

export function createWebAuthnChallenge(input: {
  repo: Repository;
  /** Bound user, or null for a discoverable-credential sign-in challenge. */
  userId: string | null;
  purpose: WebAuthnChallengePurpose;
  ttlSeconds: number;
  now: Date;
}): { challenge: string; expiresAt: string } {
  // Opportunistic cleanup: a challenge past its expiry can never be redeemed.
  const nowIso = input.now.toISOString();
  if (input.userId === null) {
    input.repo.db.prepare("DELETE FROM webauthn_challenges WHERE expires_at <= ?").run(nowIso);
  } else {
    input.repo.db
      .prepare("DELETE FROM webauthn_challenges WHERE user_id = ? AND expires_at <= ?")
      .run(input.userId, nowIso);
  }
  const challenge = randomToken(32);
  const expiresAt = new Date(input.now.getTime() + input.ttlSeconds * 1000).toISOString();
  input.repo.db
    .prepare(
      "INSERT INTO webauthn_challenges (token_hash, user_id, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(sha256Hex(challenge), input.userId, input.purpose, expiresAt, nowIso);
  return { challenge, expiresAt };
}

/**
 * Redeem a challenge exactly once. The row is deleted before any verdict is
 * returned, so a failed signature still spends the challenge: that is the
 * fail-closed direction and it means one challenge can never verify twice.
 */
export function consumeWebAuthnChallenge(input: {
  repo: Repository;
  /** Expected bound user, or null to accept either an unbound or bound challenge (login). */
  userId: string | null;
  purpose: WebAuthnChallengePurpose;
  challenge: string;
  now: Date;
}): { boundUserId: string | null } {
  const tokenHash = sha256Hex(input.challenge);
  const row = input.repo.db
    .prepare("SELECT * FROM webauthn_challenges WHERE token_hash = ?")
    .get(tokenHash) as Row | undefined;
  if (!row) throw webAuthnRefused("webauthn_challenge_unknown");
  input.repo.db.prepare("DELETE FROM webauthn_challenges WHERE token_hash = ?").run(tokenHash);
  if (str(row.purpose) !== input.purpose) throw webAuthnRefused("webauthn_challenge_unknown");
  const boundUserId = typeof row.user_id === "string" && row.user_id.length > 0 ? row.user_id : null;
  if (input.userId !== null && boundUserId !== input.userId) {
    throw webAuthnRefused("webauthn_challenge_unknown");
  }
  if (str(row.expires_at) <= input.now.toISOString()) throw webAuthnRefused("webauthn_challenge_expired");
  return { boundUserId };
}

// ── client data ────────────────────────────────────────────────────────────

interface ClientData {
  type: string;
  challenge: string;
  origin: string;
}

function parseClientData(bytes: Buffer): ClientData {
  if (bytes.length === 0 || bytes.length > MAX_CLIENT_DATA_BYTES) {
    throw webAuthnRefused("webauthn_client_data_invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw webAuthnRefused("webauthn_client_data_invalid");
  }
  if (!isRecord(parsed)) throw webAuthnRefused("webauthn_client_data_invalid");
  const { type, challenge, origin } = parsed;
  if (typeof type !== "string" || typeof challenge !== "string" || typeof origin !== "string") {
    throw webAuthnRefused("webauthn_client_data_invalid");
  }
  return { type, challenge, origin };
}

/** Exact match against the configured origins; a trailing slash is not a match. */
function assertOrigin(cfg: WebAuthnStepUpConfig, origin: string): void {
  if (!cfg.origins.includes(origin)) throw webAuthnRefused("webauthn_origin_not_allowed");
}

function assertRpId(cfg: WebAuthnStepUpConfig, rpIdHash: Buffer): void {
  const expected = sha256(Buffer.from(cfg.rpId ?? "", "utf8"));
  if (rpIdHash.length !== expected.length || !rpIdHash.equals(expected)) {
    throw webAuthnRefused("webauthn_rp_id_mismatch");
  }
}

// ── assertion verification ─────────────────────────────────────────────────

export interface AssertionEnvelope {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

function envelopeField(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (typeof value !== "string" || value.length === 0) throw webAuthnRefused("webauthn_assertion_malformed");
  return value;
}

/** Parse the `{ credentialId, clientDataJSON, authenticatorData, signature }` object. */
export function parseAssertionEnvelope(raw: unknown): AssertionEnvelope {
  if (!isRecord(raw)) throw webAuthnRefused("webauthn_assertion_malformed");
  return {
    credentialId: envelopeField(raw, "credentialId"),
    clientDataJSON: envelopeField(raw, "clientDataJSON"),
    authenticatorData: envelopeField(raw, "authenticatorData"),
    signature: envelopeField(raw, "signature"),
  };
}

/**
 * The decision body carries the assertion as a JSON string in
 * `stepUp.proof`, because `StepUpProof.proof` is a string. A proof that is not
 * that JSON object is a malformed assertion, never a pass.
 */
export function parseAssertionProof(proof: string): AssertionEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(proof) as unknown;
  } catch {
    throw webAuthnRefused("webauthn_assertion_malformed");
  }
  return parseAssertionEnvelope(parsed);
}

export interface VerifyAssertionInput {
  repo: Repository;
  config: AppConfig;
  /** The user the assertion must belong to; null only for a login assertion. */
  userId: string | null;
  purpose: WebAuthnChallengePurpose;
  envelope: AssertionEnvelope;
  now: Date;
}

/**
 * Verify one assertion end to end. Returns the credential that signed it and
 * throws a `403 step_up_required` refusal with a named reason on every failure.
 * Nothing is mutated except the spent challenge and, on success, the stored
 * signature counter.
 */
export function verifyAssertion(input: VerifyAssertionInput): WebAuthnCredentialRow {
  const cfg = requireWebAuthnConfig(input.config);
  const expectedType = input.purpose === "register" ? "webauthn.create" : "webauthn.get";

  const clientDataBytes = fromBase64Url(input.envelope.clientDataJSON);
  const clientData = parseClientData(clientDataBytes);
  if (clientData.type !== expectedType) throw webAuthnRefused("webauthn_type_invalid");

  // Single-use, TTL-bound, bound to this user and this ceremony. Spent here,
  // before the signature is examined. A login challenge may be unbound
  // (discoverable credential) or bound to the email the client supplied.
  const { boundUserId } = consumeWebAuthnChallenge({
    repo: input.repo,
    userId: input.purpose === "login" ? null : input.userId,
    purpose: input.purpose,
    challenge: clientData.challenge,
    now: input.now,
  });
  assertOrigin(cfg, clientData.origin);

  const authenticatorData = fromBase64Url(input.envelope.authenticatorData);
  const parsed = parseAuthenticatorData(authenticatorData);
  assertRpId(cfg, parsed.rpIdHash);
  if (!parsed.userPresent) throw webAuthnRefused("webauthn_user_presence_missing");
  // Presence says someone touched the authenticator; verification says the
  // person proved themselves to it. A high-risk step-up wants the latter, so it
  // is required unless the deployment explicitly relaxes the policy.
  if (cfg.requireUserVerification !== false && !parsed.userVerified) {
    throw webAuthnRefused("webauthn_user_verification_missing");
  }

  const signature = fromBase64Url(input.envelope.signature);
  if (signature.length === 0 || signature.length > MAX_SIGNATURE_BYTES) {
    throw webAuthnRefused("webauthn_signature_invalid");
  }

  const credential = webauthnCredential(input.repo, input.envelope.credentialId);
  // Another user's credential is indistinguishable from one that does not exist.
  if (!credential) throw webAuthnRefused("webauthn_credential_unknown");
  if (input.purpose === "login") {
    if (boundUserId !== null && credential.userId !== boundUserId) {
      throw webAuthnRefused("webauthn_credential_unknown");
    }
  } else if (input.userId === null || credential.userId !== input.userId) {
    throw webAuthnRefused("webauthn_credential_unknown");
  }

  const signedData = Buffer.concat([authenticatorData, sha256(clientDataBytes)]);
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({ key: Buffer.from(credential.publicKeySpki, "base64url"), format: "der", type: "spki" });
  } catch {
    throw webAuthnRefused("webauthn_credential_unknown");
  }
  if (!verifySignature("sha256", signedData, publicKey, signature)) {
    throw webAuthnRefused("webauthn_signature_invalid");
  }

  // A counter that never advanced (0 -> 0) is an authenticator that does not
  // implement one; once it has advanced, going backwards is a clone signal.
  if (parsed.signCount !== 0 && parsed.signCount <= credential.signCount) {
    throw webAuthnRefused("webauthn_counter_regressed");
  }
  recordAssertion(input.repo, credential.id, Math.max(parsed.signCount, credential.signCount), input.now.toISOString());
  return credential;
}

export interface LoginAssertionResult {
  credential: WebAuthnCredentialRow;
  user: UserRow;
}

/**
 * Verify a passkey sign-in assertion. Every refusal is `401
 * passkey_login_failed` with the same named reason the step-up path uses;
 * configuration refusals (503) pass through unchanged.
 */
export function verifyLoginAssertion(input: {
  repo: Repository;
  config: AppConfig;
  envelope: AssertionEnvelope;
  now: Date;
}): LoginAssertionResult {
  let credential: WebAuthnCredentialRow;
  try {
    credential = verifyAssertion({
      repo: input.repo,
      config: input.config,
      userId: null,
      purpose: "login",
      envelope: input.envelope,
      now: input.now,
    });
  } catch (error) {
    if (error instanceof ApiError && error.code === "step_up_required") {
      const details = isRecord(error.details) ? error.details : {};
      const reason = typeof details.reason === "string" ? (details.reason as WebAuthnStepUpReason) : "webauthn_assertion_malformed";
      throw webAuthnLoginRefused(reason);
    }
    throw error;
  }
  const user = input.repo.userById(credential.userId);
  if (!user) throw webAuthnLoginRefused("webauthn_user_unknown");
  return { credential, user };
}

// ── registration ───────────────────────────────────────────────────────────

export interface RegistrationEnvelope {
  credentialId: string;
  clientDataJSON: string;
  attestationObject: string;
  label?: string | null;
  transports?: string[];
}

export function parseRegistrationEnvelope(raw: unknown): RegistrationEnvelope {
  if (!isRecord(raw)) throw badRequest("A WebAuthn registration body is required");
  const credentialId = raw.credentialId;
  const clientDataJSON = raw.clientDataJSON;
  const attestationObject = raw.attestationObject;
  if (typeof credentialId !== "string" || typeof clientDataJSON !== "string" || typeof attestationObject !== "string") {
    throw badRequest('Fields "credentialId", "clientDataJSON" and "attestationObject" are required');
  }
  const label = typeof raw.label === "string" && raw.label.trim().length > 0 ? raw.label.trim().slice(0, 64) : null;
  const transports = Array.isArray(raw.transports)
    ? raw.transports.filter((entry): entry is string => typeof entry === "string").slice(0, 8)
    : [];
  return { credentialId, clientDataJSON, attestationObject, label, transports };
}

interface ParsedAttestation {
  fmt: string;
  authData: Buffer;
}

export function parseAttestationObject(bytes: Buffer): ParsedAttestation {
  if (bytes.length === 0 || bytes.length > MAX_ATTESTATION_BYTES) {
    throw badRequest("attestationObject is empty or larger than this server accepts");
  }
  let decoded: unknown;
  try {
    decoded = cborDecode(bytes);
  } catch {
    throw badRequest("attestationObject is not valid CBOR");
  }
  if (!(decoded instanceof Map)) throw badRequest("attestationObject must be a CBOR map");
  const fmt = decoded.get("fmt");
  const attStmt = decoded.get("attStmt");
  const authData = decoded.get("authData");
  if (typeof fmt !== "string" || !(attStmt instanceof Map) || !(authData instanceof Buffer)) {
    throw badRequest("attestationObject is missing fmt, attStmt or authData");
  }
  // Only `none` is accepted: no attestation statement is validated here, so
  // accepting a `packed` or `tpm` object would imply a trust check we do not do.
  if (fmt !== "none") throw badRequest(`Unsupported attestation format "${fmt}"; this server accepts only "none"`);
  if (attStmt.size !== 0) throw badRequest('A "none" attestation must carry an empty attStmt');
  return { fmt, authData };
}

/** Enrol a credential. Returns the stored row; every refusal is 400 or 403. */
export function registerWebAuthnCredential(input: {
  repo: Repository;
  config: AppConfig;
  userId: string;
  envelope: RegistrationEnvelope;
  now: Date;
}): WebAuthnCredentialRow {
  const cfg = requireWebAuthnConfig(input.config);
  const existing = webauthnCredential(input.repo, input.envelope.credentialId);
  if (existing) {
    throw conflict(existing.userId === input.userId ? "This passkey is already registered" : "This passkey is already registered to another account");
  }
  if (webauthnCredentials(input.repo, input.userId).length >= MAX_WEBAUTHN_CREDENTIALS) {
    throw conflict(`An account can register at most ${MAX_WEBAUTHN_CREDENTIALS} passkeys`);
  }

  const clientDataBytes = fromBase64Url(input.envelope.clientDataJSON);
  const clientData = parseClientData(clientDataBytes);
  if (clientData.type !== "webauthn.create") throw webAuthnRefused("webauthn_type_invalid");
  consumeWebAuthnChallenge({
    repo: input.repo,
    userId: input.userId,
    purpose: "register",
    challenge: clientData.challenge,
    now: input.now,
  });
  assertOrigin(cfg, clientData.origin);

  const attestation = parseAttestationObject(fromBase64Url(input.envelope.attestationObject));
  const parsed = parseAuthenticatorData(attestation.authData);
  assertRpId(cfg, parsed.rpIdHash);
  if (!parsed.userPresent) throw webAuthnRefused("webauthn_user_presence_missing");
  if (!parsed.credentialId || !parsed.coseKey) throw badRequest("The attestation carries no credential public key");
  if (parsed.credentialId !== input.envelope.credentialId) {
    throw badRequest("The attested credential id does not match the submitted credentialId");
  }

  const publicKey = coseKeyToPublicKey(parsed.coseKey);
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return insertWebAuthnCredential({
    repo: input.repo,
    userId: input.userId,
    credentialId: input.envelope.credentialId,
    publicKeySpki: toBase64Url(spki),
    signCount: parsed.signCount,
    label: input.envelope.label ?? null,
    transports: input.envelope.transports ?? [],
    nowIso: input.now.toISOString(),
  });
}

// ── the StepUpVerifier seam ────────────────────────────────────────────────

/**
 * Method `webauthn` only. A deployment injects this on the decision path; it
 * returns `true` only for a verified assertion, and every other method is a
 * plain `false` so another method can never ride on this verifier's verdict.
 */
export function createWebAuthnStepUpVerifier(deps: { repo: Repository; config: AppConfig }): StepUpVerifier {
  return (input) => {
    if (input.proof.method !== WEBAUTHN_STEP_UP_METHOD) return false;
    verifyAssertion({
      repo: deps.repo,
      config: deps.config,
      userId: input.deciderId,
      purpose: "step_up",
      envelope: parseAssertionProof(input.proof.proof),
      now: input.now,
    });
    return true;
  };
}

/**
 * The verifier a deployment with WebAuthn enabled injects: `totp` keeps the
 * built-in RFC 6238 check (an injected verifier otherwise replaces it), and
 * every other method goes to the WebAuthn assertion check.
 */
export function createStepUpProofVerifier(deps: { repo: Repository; config: AppConfig }): StepUpVerifier {
  const webauthn = createWebAuthnStepUpVerifier(deps);
  return (input) => {
    if (input.proof.method === TOTP_STEP_UP_METHOD) {
      assertTotpStepUp({ repo: deps.repo, config: deps.config, userId: input.deciderId, code: input.proof.proof, now: input.now });
      return true;
    }
    return webauthn(input);
  };
}

// ── HTTP ───────────────────────────────────────────────────────────────────

export interface WebAuthnCredentialDto {
  id: string;
  label: string | null;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

function toCredentialDto(row: WebAuthnCredentialRow): WebAuthnCredentialDto {
  return {
    id: row.id,
    label: row.label,
    transports: row.transports,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

/** A credential is bound to a person in a browser; an API token is not one. */
function requireSession(identity: Identity): string {
  if (identity.kind !== "session" || !identity.sessionId) {
    throw forbidden("Passkeys require a browser session, not an API token");
  }
  return identity.sessionId;
}

function requireUser(repo: Repository, identity: Identity): UserRow {
  const user = repo.userById(identity.userId);
  if (!user) throw unauthorized();
  return user;
}

export interface WebAuthnRouteDeps {
  loginLockout?: LoginLockout;
  lockoutConfig?: LoginLockoutConfig;
  /** Per-IP limiter for the unauthenticated `login/options` challenge mint. */
  loginOptionsLimiter?: SlidingWindowLimiter;
}

function clientIp(request: { req: { socket: { remoteAddress?: string } } }): string {
  return request.req.socket.remoteAddress ?? "unknown";
}

function lockoutError(
  request: { res: { setHeader(name: string, value: string): void } },
  verdict: LockoutVerdict,
): ApiError {
  request.res.setHeader("retry-after", String(verdict.retryAfterSeconds));
  const unavailable = verdict.reason === "store_unavailable";
  return new ApiError(
    429,
    unavailable ? "lockout_unavailable" : "account_locked",
    unavailable
      ? "Login lockout state is unavailable; refusing the attempt"
      : "Too many failed login attempts; try again later",
    { retryAfterSeconds: verdict.retryAfterSeconds },
  );
}

function emitPasskeyEvent(
  request: { repo: Repository; events: { publish(event: { id: string; workspaceId: string; type: string; payload: unknown; createdAt: string }): void }; now(): Date },
  userId: string,
  type: string,
  payload: Record<string, unknown>,
): void {
  const nowIso = request.now().toISOString();
  for (const membership of request.repo.listWorkspacesForUser(userId)) {
    const event = {
      id: newId("evt"),
      workspaceId: membership.id,
      type,
      payload: { workspaceId: membership.id, userId, ...payload },
      createdAt: nowIso,
    };
    request.repo.appendEvent({ ...event, payloadJson: JSON.stringify(event.payload) });
    request.events.publish(event);
  }
}

export function registerWebAuthnRoutes(router: Router, deps: WebAuthnRouteDeps = {}): void {
  const loginOptionsLimiter = deps.loginOptionsLimiter ?? new SlidingWindowLimiter(60, 60_000);
  router.post("/api/v1/auth/webauthn/register/options", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    requireSession(identity);
    const cfg = requireWebAuthnConfig(request.config);
    const user = requireUser(request.repo, identity);
    const existing = webauthnCredentials(request.repo, identity.userId);
    const { challenge, expiresAt } = createWebAuthnChallenge({
      repo: request.repo,
      userId: identity.userId,
      purpose: "register",
      ttlSeconds: cfg.challengeTtlSeconds,
      now: request.now(),
    });
    return {
      body: {
        options: {
          challenge,
          rp: { id: cfg.rpId, name: cfg.rpName },
          user: { id: toBase64Url(Buffer.from(user.id, "utf8")), name: user.email, displayName: user.name },
          pubKeyCredParams: [{ type: "public-key", alg: WEBAUTHN_ALG_ES256 }],
          timeout: cfg.challengeTtlSeconds * 1000,
          attestation: "none",
          authenticatorSelection: {
            residentKey: "preferred",
            userVerification: cfg.requireUserVerification !== false ? "required" : "preferred",
          },
          excludeCredentials: existing.map((credential) => ({
            type: "public-key",
            id: credential.id,
            ...(credential.transports.length > 0 ? { transports: credential.transports } : {}),
          })),
        },
        expiresAt,
      },
    };
  });

  router.post("/api/v1/auth/webauthn/register/verify", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    requireSession(identity);
    requireWebAuthnConfig(request.config);
    const credential = registerWebAuthnCredential({
      repo: request.repo,
      config: request.config,
      userId: identity.userId,
      envelope: parseRegistrationEnvelope(request.body),
      now: request.now(),
    });
    return { status: 201, body: { credential: toCredentialDto(credential) } };
  });

  router.get("/api/v1/auth/webauthn/credentials", async (request) => {
    const identity = requireIdentity(request);
    // Readable even when the feature is off, so a console can show state
    // instead of an error; `enabled` says whether assertions would be accepted.
    return {
      body: {
        enabled: isConfigured(request.config),
        credentials: webauthnCredentials(request.repo, identity.userId).map(toCredentialDto),
      },
    };
  });

  router.delete("/api/v1/auth/webauthn/credentials/:id", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    requireSession(identity);
    const removed = deleteWebAuthnCredential(request.repo, identity.userId, request.params.id as string);
    if (!removed) throw notFound("No passkey with that id is registered to this account");
    emitPasskeyEvent(request, identity.userId, "auth.passkey.revoked", {
      credentialId: request.params.id as string,
      scope: "single",
      actorUserId: identity.userId,
    });
    return { body: { deleted: true } };
  });

  router.delete("/api/v1/auth/webauthn/credentials", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    requireSession(identity);
    const credentials = webauthnCredentials(request.repo, identity.userId);
    for (const credential of credentials) {
      deleteWebAuthnCredential(request.repo, identity.userId, credential.id);
    }
    if (credentials.length > 0) {
      emitPasskeyEvent(request, identity.userId, "auth.passkey.revoked", {
        scope: "all",
        revokedCount: credentials.length,
        actorUserId: identity.userId,
      });
    }
    return { body: { deleted: credentials.length } };
  });

  router.post("/api/v1/auth/webauthn/login/options", async (request) => {
    const cfg = requireWebAuthnConfig(request.config);
    if (!loginOptionsLimiter.take(clientIp(request), request.now().getTime())) {
      throw tooManyRequests("Too many passkey sign-in attempts; try again in a minute");
    }
    const body = isRecord(request.body) ? request.body : {};
    const emailRaw = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const user = emailRaw.length > 0 ? request.repo.userByEmail(emailRaw) : undefined;
    const credentials = user ? webauthnCredentials(request.repo, user.id) : [];
    const { challenge, expiresAt } = createWebAuthnChallenge({
      repo: request.repo,
      userId: user ? user.id : null,
      purpose: "login",
      ttlSeconds: cfg.challengeTtlSeconds,
      now: request.now(),
    });
    return {
      body: {
        options: {
          challenge,
          rpId: cfg.rpId,
          timeout: cfg.challengeTtlSeconds * 1000,
          userVerification: cfg.requireUserVerification !== false ? "required" : "preferred",
          allowCredentials: credentials.map((credential) => ({
            type: "public-key",
            id: credential.id,
            ...(credential.transports.length > 0 ? { transports: credential.transports } : {}),
          })),
        },
        expiresAt,
      },
    };
  });

  router.post("/api/v1/auth/webauthn/login/verify", async (request) => {
    requireWebAuthnConfig(request.config);
    const now = request.now();
    const nowMs = now.getTime();
    const lockoutConfig = deps.lockoutConfig ?? DEFAULT_LOGIN_LOCKOUT;
    const lockout = deps.loginLockout;
    const ipKey = ipLockoutKey(clientIp(request));
    const envelope = parseAssertionEnvelope(request.body);

    // A challenge bound to an email names the account before the signature is
    // checked, so a failed attempt can be counted against that account's
    // lockout bucket as well as the IP bucket.
    let boundEmailKey: string | null = null;
    try {
      const clientData = parseClientData(fromBase64Url(envelope.clientDataJSON));
      const row = request.repo.db
        .prepare("SELECT user_id FROM webauthn_challenges WHERE token_hash = ?")
        .get(sha256Hex(clientData.challenge)) as { user_id?: string | null } | undefined;
      if (typeof row?.user_id === "string" && row.user_id.length > 0) {
        const boundUser = request.repo.userById(row.user_id);
        if (boundUser) boundEmailKey = emailLockoutKey(boundUser.email);
      }
    } catch {
      // A malformed assertion is refused by the verifier below.
    }

    if (lockout && lockoutConfig.enabled) {
      const verdicts = [lockout.check(ipKey, nowMs), ...(boundEmailKey ? [lockout.check(boundEmailKey, nowMs)] : [])];
      const locked = verdicts
        .filter((verdict) => verdict.locked)
        .sort((left, right) => right.retryAfterSeconds - left.retryAfterSeconds)[0];
      if (locked) throw lockoutError(request, locked);
    }

    let verified: LoginAssertionResult;
    try {
      verified = verifyLoginAssertion({ repo: request.repo, config: request.config, envelope, now });
    } catch (error) {
      if (lockout && lockoutConfig.enabled && error instanceof ApiError && error.code === "passkey_login_failed") {
        const ipVerdict = lockout.recordFailure(ipKey, lockoutConfig.ipLimit, nowMs);
        const emailVerdict = boundEmailKey
          ? lockout.recordFailure(boundEmailKey, lockoutConfig.emailLimit, nowMs)
          : null;
        const locked = emailVerdict?.locked ? emailVerdict : ipVerdict.locked ? ipVerdict : null;
        if (locked) throw lockoutError(request, locked);
      }
      throw error;
    }

    const emailKey = emailLockoutKey(verified.user.email);
    if (lockout && lockoutConfig.enabled) {
      const verdict = lockout.check(emailKey, nowMs);
      if (verdict.locked) throw lockoutError(request, verdict);
      lockout.clear(emailKey);
    }

    const nowIso = now.toISOString();
    request.repo.markUserLogin(verified.user.id, nowIso);
    const issued = issueSession({
      repo: request.repo,
      config: request.config,
      userId: verified.user.id,
      userAgent: userAgentOf(request.req.headers["user-agent"]),
      now,
    });
    request.res.setHeader("set-cookie", [
      sessionCookie(request.config, issued.token),
      csrfCookie(request.config, issued.csrfToken),
    ]);
    emitPasskeyEvent(request, verified.user.id, "auth.passkey.login", {
      credentialId: verified.credential.id,
      actorKind: "user",
    });
    return {
      body: {
        user: {
          id: verified.user.id,
          email: verified.user.email,
          name: verified.user.name,
          createdAt: verified.user.createdAt,
          lastLoginAt: nowIso,
        },
        csrfToken: issued.csrfToken,
        expiresAt: issued.session.expiresAt,
      },
    };
  });

  router.post("/api/v1/auth/webauthn/step-up/options", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    requireSession(identity);
    const cfg = requireWebAuthnConfig(request.config);
    const credentials = webauthnCredentials(request.repo, identity.userId);
    if (credentials.length === 0) {
      throw new ApiError(400, "webauthn_not_enrolled", "No passkey is enrolled for this account; register one first");
    }
    const { challenge, expiresAt } = createWebAuthnChallenge({
      repo: request.repo,
      userId: identity.userId,
      purpose: "step_up",
      ttlSeconds: cfg.challengeTtlSeconds,
      now: request.now(),
    });
    return {
      body: {
        options: {
          challenge,
          rpId: cfg.rpId,
          timeout: cfg.challengeTtlSeconds * 1000,
          userVerification: cfg.requireUserVerification !== false ? "required" : "preferred",
          allowCredentials: credentials.map((credential) => ({
            type: "public-key",
            id: credential.id,
            ...(credential.transports.length > 0 ? { transports: credential.transports } : {}),
          })),
        },
        expiresAt,
      },
    };
  });

  router.post("/api/v1/auth/webauthn/step-up/verify", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const sessionId = requireSession(identity);
    requireWebAuthnConfig(request.config);
    const now = request.now();
    verifyAssertion({
      repo: request.repo,
      config: request.config,
      userId: identity.userId,
      purpose: "step_up",
      envelope: parseAssertionEnvelope(request.body),
      now,
    });
    request.repo.markSessionStepUp(sessionId, now.toISOString(), WEBAUTHN_STEP_UP_METHOD);
    const ttlSeconds = approvalStepUpConfig(request.config).ttlSeconds;
    return {
      body: {
        stepUp: {
          active: true,
          verifiedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
          method: WEBAUTHN_STEP_UP_METHOD,
          ttlSeconds,
        },
      },
    };
  });
}
