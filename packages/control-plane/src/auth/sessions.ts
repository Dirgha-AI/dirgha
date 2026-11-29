/**
 * Cookie sessions: the client holds a 32-byte opaque token, the database holds
 * only its SHA-256. The CSRF token follows the double-submit pattern — the raw
 * value goes into the readable `dirgha_csrf` cookie and is hashed into
 * `sessions.csrf_hash`; `requireCsrf` compares both.
 */

import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { CSRF_COOKIE, SESSION_COOKIE, expireCookie, serializeCookie } from "../http/cookies.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import type { SessionRow } from "../types.ts";

export const SESSION_TOKEN_BYTES = 32;
export const CSRF_TOKEN_BYTES = 32;

export function sessionTtlSeconds(config: AppConfig): number {
  return Math.max(1, Math.trunc(config.sessionTtlHours * 3600));
}

export interface IssuedSession {
  token: string;
  csrfToken: string;
  session: SessionRow;
}

export function issueSession(input: {
  repo: Repository;
  config: AppConfig;
  userId: string;
  userAgent?: string | null;
  now: Date;
}): IssuedSession {
  const token = randomToken(SESSION_TOKEN_BYTES);
  const csrfToken = randomToken(CSRF_TOKEN_BYTES);
  const ttl = sessionTtlSeconds(input.config);
  const expiresAt = new Date(input.now.getTime() + ttl * 1000).toISOString();
  const session = input.repo.createSession({
    id: newId("sess"),
    userId: input.userId,
    tokenHash: sha256Hex(token),
    csrfHash: sha256Hex(csrfToken),
    createdAt: input.now.toISOString(),
    expiresAt,
    userAgent: input.userAgent ?? null,
  });
  return { token, csrfToken, session };
}

export function sessionCookie(config: AppConfig, token: string): string {
  return serializeCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "Lax",
    path: "/",
    maxAgeSeconds: sessionTtlSeconds(config),
  });
}

/** Readable by the SPA so it can echo the token in `x-dirgha-csrf`. */
export function csrfCookie(config: AppConfig, csrfToken: string): string {
  return serializeCookie(CSRF_COOKIE, csrfToken, {
    httpOnly: false,
    secure: config.secureCookies,
    sameSite: "Lax",
    path: "/",
    maxAgeSeconds: sessionTtlSeconds(config),
  });
}

export function clearSessionCookies(config: AppConfig): string[] {
  return [expireCookie(SESSION_COOKIE, config.secureCookies), expireCookie(CSRF_COOKIE, config.secureCookies)];
}

export function revokeSession(repo: Repository, sessionId: string, now: Date): void {
  repo.revokeSession(sessionId, now.toISOString());
}

export function userAgentOf(userAgent: string | string[] | undefined): string | null {
  if (typeof userAgent === "string") return userAgent.slice(0, 255);
  if (Array.isArray(userAgent) && typeof userAgent[0] === "string") return userAgent[0].slice(0, 255);
  return null;
}
