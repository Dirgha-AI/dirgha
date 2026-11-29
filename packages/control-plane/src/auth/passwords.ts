/**
 * Password hashing: scrypt with a per-user random salt, stored as
 * `scrypt$<N>$<r>$<p>$<saltB64>$<hashB64>`. Parameters travel with the hash so
 * they can be raised later without invalidating existing rows.
 */

import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { badRequest } from "../http/errors.ts";

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 200;

/**
 * Stored for accounts that exist only through a provider identity. It is not a
 * valid `scrypt` string, so `verifyPassword` rejects every password for such a
 * row — there is no password to guess and none to set implicitly.
 */
export const NO_PASSWORD_HASH = "!oauth";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAX_MEM = 64 * 1024 * 1024;
/** Refuse tampered rows that would make verification a denial-of-service. */
const MAX_N = 1 << 20;
const MAX_R = 32;
const MAX_P = 16;

export function assertPasswordPolicy(password: string): void {
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw badRequest(`Password must be at least ${PASSWORD_MIN_LENGTH} characters`);
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw badRequest(`Password must be at most ${PASSWORD_MAX_LENGTH} characters`);
  }
}

export function hashPassword(password: string): string {
  assertPasswordPolicy(password);
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const hash = scryptSync(password, salt, SCRYPT_KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAX_MEM,
  });
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString("base64"),
    hash.toString("base64"),
  ].join("$");
}

interface ParsedHash {
  n: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

function parseHash(stored: string): ParsedHash | undefined {
  const parts = stored.split("$");
  if (parts.length !== 6) return undefined;
  const [scheme, nRaw, rRaw, pRaw, saltRaw, hashRaw] = parts as [string, string, string, string, string, string];
  if (scheme !== "scrypt") return undefined;
  const n = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);
  if (!Number.isInteger(n) || n < 2 || n > MAX_N || (n & (n - 1)) !== 0) return undefined;
  if (!Number.isInteger(r) || r < 1 || r > MAX_R) return undefined;
  if (!Number.isInteger(p) || p < 1 || p > MAX_P) return undefined;
  const salt = Buffer.from(saltRaw, "base64");
  const hash = Buffer.from(hashRaw, "base64");
  if (salt.length === 0 || hash.length === 0) return undefined;
  return { n, r, p, salt, hash };
}

/** Constant-time verification; any malformed stored value fails closed. */
export function verifyPassword(password: string, stored: string | undefined): boolean {
  if (!stored) return false;
  const parsed = parseHash(stored);
  if (!parsed) return false;
  let candidate: Buffer;
  try {
    candidate = scryptSync(password, parsed.salt, parsed.hash.length, {
      N: parsed.n,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT_MAX_MEM,
    });
  } catch {
    return false;
  }
  if (candidate.length !== parsed.hash.length) return false;
  return timingSafeEqual(candidate, parsed.hash);
}
