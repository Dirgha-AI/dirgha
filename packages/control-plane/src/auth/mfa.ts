/**
 * TOTP multi-factor authentication (RFC 6238) for the control plane.
 *
 * The TOTP secret is sealed with the deployment master key - the same
 * AES-256-GCM helper that protects workspace policy keys - and recovery codes
 * are stored only as SHA-256 hashes. A pending login is a single-use row keyed
 * by the SHA-256 of a 32-byte token, so reading the database never yields a
 * usable credential. Every comparison of a secret or a code is constant-time.
 *
 * The SQL lives here rather than in `db/repository.ts`, following the
 * slice-owned-store pattern (`automations/store.ts`): these tables belong to
 * the auth slice and nothing outside it reads them.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import type { AppContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import { ApiError, badRequest, unauthorized } from "../http/errors.ts";
import { requireCsrf, requireIdentity } from "../http/guards.ts";
import type { Router } from "../http/router.ts";
import { decryptSecret, encryptSecret, randomToken, safeEqual, sha256Hex } from "../lib/crypto.ts";
import type { PublicUser, UserRow } from "../types.ts";
import { csrfCookie, issueSession, sessionCookie, userAgentOf } from "./sessions.ts";

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** RFC 4226 recommends at least 128 bits; 160 is the RFC 6238 test-vector size. */
export const TOTP_SECRET_BYTES = 20;
export const RECOVERY_CODE_COUNT = 8;
export const RECOVERY_CODE_HEX_CHARS = 10;
export const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MFA_MAX_ATTEMPTS = 5;

// ── base32 (RFC 4648, alphabet A-Z2-7) ───────────────────────────────────────

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Encode bytes without padding: the canonical form authenticator apps accept. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Decode base32, accepting the shapes users paste: lower case, spaces,
 * hyphens and `=` padding are ignored. Any other character is an error, and
 * leftover bits that cannot form a whole byte are rejected rather than
 * silently dropped.
 */
export function base32Decode(input: string): Buffer {
  const cleaned = input
    .replace(/[\s-]/g, "")
    .replace(/=+$/, "")
    .toUpperCase();
  if (cleaned.length === 0) throw new Error("base32 input is empty");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error(`invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  if (bits >= 5) throw new Error("base32 input has trailing bits that do not form a byte");
  return Buffer.from(out);
}

// ── TOTP ────────────────────────────────────────────────────────────────────

/** 20 random bytes, base32-encoded: the shared secret an app scans. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(TOTP_SECRET_BYTES));
}

function counterBuffer(counter: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  return buffer;
}

/**
 * RFC 6238: HMAC-SHA1 over the 8-byte big-endian time counter, then RFC 4226
 * dynamic truncation. `digits` defaults to 6; 8 exists so the RFC's published
 * test vectors can be checked verbatim.
 */
export function totpCode(secretBase32: string, timeMs: number, digits = TOTP_DIGITS): string {
  if (digits !== 6 && digits !== 8) throw new Error("TOTP digits must be 6 or 8");
  const counter = Math.max(0, Math.floor(timeMs / 1000 / TOTP_STEP_SECONDS));
  const digest = createHmac("sha1", base32Decode(secretBase32)).update(counterBuffer(counter)).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/**
 * Verify a 6-digit code against `timeMs` and +/- `window` steps. Returns the
 * matched step (the RFC 6238 time counter) so callers can enforce replay
 * protection with a stored high-water mark, or null when nothing matches.
 */
export function verifyTotp(secretBase32: string, code: string, timeMs: number, window = 1): number | null {
  const candidate = code.trim();
  if (!/^\d{6}$/.test(candidate)) return null;
  const counter = Math.max(0, Math.floor(timeMs / 1000 / TOTP_STEP_SECONDS));
  const span = Math.max(0, Math.trunc(window));
  const right = Buffer.from(candidate, "utf8");
  for (let offset = 0; offset <= span; offset += 1) {
    // Check the current step first, then the older/newer neighbours.
    const steps = offset === 0 ? [counter] : [counter - offset, counter + offset];
    for (const step of steps) {
      if (step < 0) continue;
      let expected: Buffer;
      try {
        expected = Buffer.from(totpCode(secretBase32, step * TOTP_STEP_SECONDS * 1000), "utf8");
      } catch {
        // A secret that cannot be decoded is a failed verification, never a pass.
        return null;
      }
      if (expected.length === right.length && timingSafeEqual(expected, right)) return step;
    }
  }
  return null;
}

/** `otpauth://` provisioning URI that authenticator apps scan. */
export function otpauthUri(secretBase32: string, email: string, issuer = "Dirgha"): string {
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${issuer}:${email}?${params.toString()}`;
}

// ── recovery codes ─────────────────────────────────────────────────────────

/** Case- and separator-insensitive: users retype these from paper. */
export function normalizeRecoveryCode(code: string): string {
  return code
    .trim()
    .toLowerCase()
    .replace(/[\s-]/g, "");
}

/** 8 single-use codes, 10 lowercase hex characters each (40 bits). */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => randomBytes(RECOVERY_CODE_HEX_CHARS / 2).toString("hex"));
}

export function hashRecoveryCodes(codes: readonly string[]): string[] {
  return codes.map((code) => sha256Hex(normalizeRecoveryCode(code)));
}

/**
 * Index of the matching stored hash, or -1. Every entry is compared (in
 * constant time per entry) so the loop does not leak which one matched.
 */
export function matchRecoveryCode(hashes: readonly string[], candidate: string): number {
  const target = sha256Hex(normalizeRecoveryCode(candidate));
  let matched = -1;
  for (let index = 0; index < hashes.length; index += 1) {
    if (safeEqual(hashes[index] as string, target) && matched === -1) matched = index;
  }
  return matched;
}

// ── storage (slice-owned tables) ───────────────────────────────────────────

type Row = Record<string, unknown>;

export interface UserMfaRow {
  userId: string;
  secretEncrypted: string;
  enabled: boolean;
  recoveryCodesHash: string[];
  lastUsedStep: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface MfaChallengeRow {
  tokenHash: string;
  userId: string;
  expiresAt: string;
  attempts: number;
  createdAt: string;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A malformed stored list fails closed to "no recovery codes", never to a pass. */
function parseRecoveryHashes(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function toUserMfa(row: Row): UserMfaRow {
  return {
    userId: str(row.user_id),
    secretEncrypted: str(row.secret_encrypted),
    enabled: Number(row.enabled) === 1,
    recoveryCodesHash: parseRecoveryHashes(str(row.recovery_codes_hash)),
    lastUsedStep: nullableNumber(row.last_used_step),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toMfaChallenge(row: Row): MfaChallengeRow {
  return {
    tokenHash: str(row.token_hash),
    userId: str(row.user_id),
    expiresAt: str(row.expires_at),
    attempts: Number(row.attempts ?? 0),
    createdAt: str(row.created_at),
  };
}

export function userMfa(repo: Repository, userId: string): UserMfaRow | undefined {
  const row = repo.db.prepare("SELECT * FROM user_mfa WHERE user_id = ?").get(userId) as Row | undefined;
  return row ? toUserMfa(row) : undefined;
}

/**
 * Enroll (or re-enroll) replaces the secret and recovery codes and leaves MFA
 * disabled until a code proves the authenticator holds the new secret. The
 * replay high-water mark is reset because it belongs to the old secret.
 */
export function upsertUserMfa(input: {
  repo: Repository;
  userId: string;
  secretEncrypted: string;
  recoveryCodesHash: string[];
  nowIso: string;
}): UserMfaRow {
  input.repo.db
    .prepare(
      `INSERT INTO user_mfa (user_id, secret_encrypted, enabled, recovery_codes_hash, last_used_step, created_at, updated_at)
       VALUES (?, ?, 0, ?, NULL, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         secret_encrypted = excluded.secret_encrypted,
         enabled = 0,
         recovery_codes_hash = excluded.recovery_codes_hash,
         last_used_step = NULL,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.userId,
      input.secretEncrypted,
      JSON.stringify(input.recoveryCodesHash),
      input.nowIso,
      input.nowIso,
    );
  return userMfa(input.repo, input.userId) as UserMfaRow;
}

export function activateUserMfa(repo: Repository, userId: string, step: number, at: string): void {
  repo.db
    .prepare("UPDATE user_mfa SET enabled = 1, last_used_step = ?, updated_at = ? WHERE user_id = ?")
    .run(step, at, userId);
}

export function touchUserMfaStep(repo: Repository, userId: string, step: number, at: string): void {
  repo.db
    .prepare("UPDATE user_mfa SET last_used_step = ?, updated_at = ? WHERE user_id = ?")
    .run(step, at, userId);
}

export function updateRecoveryCodeHashes(repo: Repository, userId: string, hashes: string[], at: string): void {
  repo.db
    .prepare("UPDATE user_mfa SET recovery_codes_hash = ?, updated_at = ? WHERE user_id = ?")
    .run(JSON.stringify(hashes), at, userId);
}

export function deleteUserMfa(repo: Repository, userId: string): void {
  repo.db.prepare("DELETE FROM user_mfa WHERE user_id = ?").run(userId);
}

export function createMfaChallenge(input: {
  repo: Repository;
  tokenHash: string;
  userId: string;
  expiresAt: string;
  createdAt: string;
}): void {
  // Opportunistic cleanup: an expired challenge can never be redeemed.
  input.repo.db
    .prepare("DELETE FROM mfa_challenges WHERE user_id = ? AND expires_at <= ?")
    .run(input.userId, input.createdAt);
  input.repo.db
    .prepare(
      "INSERT INTO mfa_challenges (token_hash, user_id, expires_at, attempts, created_at) VALUES (?, ?, ?, 0, ?)",
    )
    .run(input.tokenHash, input.userId, input.expiresAt, input.createdAt);
}

export function mfaChallengeByHash(repo: Repository, tokenHash: string): MfaChallengeRow | undefined {
  const row = repo.db.prepare("SELECT * FROM mfa_challenges WHERE token_hash = ?").get(tokenHash) as Row | undefined;
  return row ? toMfaChallenge(row) : undefined;
}

/** Returns the new attempt count, so the caller can refuse at the limit. */
export function incrementMfaChallengeAttempts(repo: Repository, tokenHash: string): number {
  repo.db.prepare("UPDATE mfa_challenges SET attempts = attempts + 1 WHERE token_hash = ?").run(tokenHash);
  const row = repo.db.prepare("SELECT attempts FROM mfa_challenges WHERE token_hash = ?").get(tokenHash) as
    | { attempts?: number }
    | undefined;
  return Number(row?.attempts ?? 0);
}

export function deleteMfaChallenge(repo: Repository, tokenHash: string): void {
  repo.db.prepare("DELETE FROM mfa_challenges WHERE token_hash = ?").run(tokenHash);
}

// ── HTTP ───────────────────────────────────────────────────────────────────

function masterKeyUnconfigured(): ApiError {
  return new ApiError(
    503,
    "master_key_unconfigured",
    "DIRGHA_MASTER_KEY is not configured; MFA is disabled on this deployment",
  );
}

function requireMasterKey(config: AppConfig): string {
  if (!config.masterKey) throw masterKeyUnconfigured();
  return config.masterKey;
}

/** A stored secret that no longer decrypts is server state, not a bad code. */
export function decryptMfaSecret(row: UserMfaRow, config: AppConfig): string {
  const masterKey = requireMasterKey(config);
  try {
    return decryptSecret(row.secretEncrypted, masterKey);
  } catch {
    throw new ApiError(500, "mfa_secret_unreadable", "Stored MFA secret cannot be decrypted with the configured master key");
  }
}

function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

/** One shape for every failed challenge, so a caller cannot probe which part failed. */
function invalidMfa(): ApiError {
  return unauthorized("MFA challenge is invalid, expired, or the code is incorrect");
}

function optionalField(body: unknown, field: string): string {
  const value = isRecord(body) ? body[field] : undefined;
  return typeof value === "string" ? value.trim() : "";
}

/** Create the 5-minute single-use challenge returned by the password step. */
export function beginMfaChallenge(repo: Repository, userId: string, now: Date): { mfaToken: string; expiresAt: string } {
  const mfaToken = randomToken(32);
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + MFA_CHALLENGE_TTL_MS).toISOString();
  createMfaChallenge({ repo, tokenHash: sha256Hex(mfaToken), userId, expiresAt, createdAt });
  return { mfaToken, expiresAt };
}

export function registerMfaRoutes(router: Router, _ctx: AppContext): void {
  router.post("/api/v1/auth/mfa/enroll", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const masterKey = requireMasterKey(request.config);
    const user = request.repo.userById(identity.userId);
    if (!user) throw unauthorized();

    const secret = generateTotpSecret();
    const recoveryCodes = generateRecoveryCodes();
    upsertUserMfa({
      repo: request.repo,
      userId: user.id,
      secretEncrypted: encryptSecret(secret, masterKey),
      recoveryCodesHash: hashRecoveryCodes(recoveryCodes),
      nowIso: request.now().toISOString(),
    });

    return {
      body: {
        secret,
        otpauthUri: otpauthUri(secret, user.email),
        recoveryCodes,
      },
    };
  });

  router.post("/api/v1/auth/mfa/activate", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const row = userMfa(request.repo, identity.userId);
    if (!row) throw badRequest("Enroll in MFA before activating it");
    if (row.enabled) throw badRequest("MFA is already enabled");

    const code = requireString(request.body, "code", { maxLength: 16 });
    const secret = decryptMfaSecret(row, request.config);
    const now = request.now();
    const step = verifyTotp(secret, code, now.getTime());
    if (step === null) throw badRequest("Invalid authentication code");

    activateUserMfa(request.repo, identity.userId, step, now.toISOString());
    return { body: { enabled: true } };
  });

  router.get("/api/v1/auth/mfa/status", async (request) => {
    const identity = requireIdentity(request);
    const row = userMfa(request.repo, identity.userId);
    return {
      body: {
        enabled: row?.enabled === true,
        recoveryCodesRemaining: row ? row.recoveryCodesHash.length : 0,
      },
    };
  });

  router.post("/api/v1/auth/mfa/disable", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const row = userMfa(request.repo, identity.userId);
    if (!row || !row.enabled) throw badRequest("MFA is not enabled");

    const code = requireString(request.body, "code", { maxLength: 64 });
    const secret = decryptMfaSecret(row, request.config);
    const now = request.now();
    const totpAccepted = verifyTotp(secret, code, now.getTime()) !== null;
    const recoveryAccepted = !totpAccepted && matchRecoveryCode(row.recoveryCodesHash, code) >= 0;
    if (!totpAccepted && !recoveryAccepted) throw badRequest("Invalid authentication code");

    deleteUserMfa(request.repo, identity.userId);
    return { body: { enabled: false } };
  });

  router.post("/api/v1/auth/login/mfa", async (request) => {
    const mfaToken = optionalField(request.body, "mfaToken");
    const now = request.now();
    const challenge = mfaToken ? mfaChallengeByHash(request.repo, sha256Hex(mfaToken)) : undefined;
    if (!challenge) throw invalidMfa();
    if (challenge.expiresAt <= now.toISOString() || challenge.attempts >= MFA_MAX_ATTEMPTS) {
      deleteMfaChallenge(request.repo, challenge.tokenHash);
      throw invalidMfa();
    }

    const user = request.repo.userById(challenge.userId);
    const row = userMfa(request.repo, challenge.userId);
    if (!user || !row || !row.enabled) throw invalidMfa();

    const code = optionalField(request.body, "code");
    const recoveryCode = optionalField(request.body, "recoveryCode");
    if ((code.length > 0) === (recoveryCode.length > 0)) {
      throw badRequest('Provide exactly one of "code" or "recoveryCode"');
    }

    let verified = false;
    if (code.length > 0) {
      const secret = decryptMfaSecret(row, request.config);
      const step = verifyTotp(secret, code, now.getTime());
      // last_used_step is a high-water mark: a code from a step already spent
      // is a replay even though the HMAC still matches.
      if (step !== null && (row.lastUsedStep === null || step > row.lastUsedStep)) {
        touchUserMfaStep(request.repo, row.userId, step, now.toISOString());
        verified = true;
      }
    } else {
      const index = matchRecoveryCode(row.recoveryCodesHash, recoveryCode);
      if (index >= 0) {
        const remaining = row.recoveryCodesHash.filter((_, position) => position !== index);
        updateRecoveryCodeHashes(request.repo, row.userId, remaining, now.toISOString());
        verified = true;
      }
    }

    if (!verified) {
      incrementMfaChallengeAttempts(request.repo, challenge.tokenHash);
      throw invalidMfa();
    }

    deleteMfaChallenge(request.repo, challenge.tokenHash);
    const nowIso = now.toISOString();
    request.repo.markUserLogin(user.id, nowIso);
    const issued = issueSession({
      repo: request.repo,
      config: request.config,
      userId: user.id,
      userAgent: userAgentOf(request.req.headers["user-agent"]),
      now,
    });
    request.res.setHeader("set-cookie", [
      sessionCookie(request.config, issued.token),
      csrfCookie(request.config, issued.csrfToken),
    ]);

    return {
      body: {
        user: toPublicUser({ ...user, lastLoginAt: nowIso }),
        csrfToken: issued.csrfToken,
        expiresAt: issued.session.expiresAt,
      },
    };
  });
}
