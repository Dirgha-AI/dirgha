/**
 * The signed-in session: what is stored, where, and when it is stale.
 *
 * Tokens live only in a `SessionVault` — an injected secret store. This module
 * has no access to `localStorage` (and never imports it), so a token cannot
 * reach a web-storage area that survives in the profile directory. The
 * in-memory vault is the default until a native keystore adapter is wired;
 * the UI labels that session "not persisted".
 */

import { SsoError } from "./errors";

export const SSO_SESSION_KEY = "dirgha.desktop.sso.session.v1";

export interface SsoSession {
  issuer: string;
  clientId: string;
  subject: string;
  email?: string;
  name?: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  tokenType: string;
  scope?: string;
  /** ms since epoch. */
  issuedAt: number;
  /** ms since epoch. */
  expiresAt: number;
}

/** The non-secret part of a session: everything the UI may render. */
export interface SsoIdentity {
  issuer: string;
  subject: string;
  email?: string;
  name?: string;
  expiresAt: number;
}

export interface SessionVault {
  /** False means the vault keeps the session only for this process. */
  readonly persistent: boolean;
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface MemoryVault extends SessionVault {
  readonly size: number;
  keys(): string[];
}

export function createMemoryVault(): MemoryVault {
  const entries = new Map<string, string>();
  return {
    persistent: false,
    get size() {
      return entries.size;
    },
    keys: () => [...entries.keys()],
    async read(key) {
      return entries.get(key) ?? null;
    },
    async write(key, value) {
      entries.set(key, value);
    },
    async remove(key) {
      entries.delete(key);
    },
  };
}

/** Refresh this long before expiry, so a request never races the deadline. */
export const SESSION_EXPIRY_SKEW_MS = 30_000;

export function serializeSession(session: SsoSession): string {
  return JSON.stringify(session);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Parse a stored session strictly. Anything malformed returns `null` rather
 * than a partially trusted session, and the caller signs in again.
 */
export function parseSession(raw: string | null): SsoSession | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const strings = ["issuer", "clientId", "subject", "accessToken", "tokenType"];
  if (strings.some((key) => typeof record[key] !== "string" || !record[key])) {
    return null;
  }
  const issuedAt = record.issuedAt;
  const expiresAt = record.expiresAt;
  if (
    typeof issuedAt !== "number" ||
    !Number.isFinite(issuedAt) ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    return null;
  }
  return {
    issuer: record.issuer as string,
    clientId: record.clientId as string,
    subject: record.subject as string,
    email: optionalString(record.email),
    name: optionalString(record.name),
    accessToken: record.accessToken as string,
    refreshToken: optionalString(record.refreshToken),
    idToken: optionalString(record.idToken),
    tokenType: record.tokenType as string,
    scope: optionalString(record.scope),
    issuedAt,
    expiresAt,
  };
}

async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    throw new SsoError(
      "storage_unavailable",
      "the session store is unavailable",
      cause,
    );
  }
}

export function loadSession(vault: SessionVault): Promise<SsoSession | null> {
  return guarded(async () => parseSession(await vault.read(SSO_SESSION_KEY)));
}

export function saveSession(
  vault: SessionVault,
  session: SsoSession,
): Promise<void> {
  return guarded(() => vault.write(SSO_SESSION_KEY, serializeSession(session)));
}

export function clearSession(vault: SessionVault): Promise<void> {
  return guarded(() => vault.remove(SSO_SESSION_KEY));
}

export function isSessionExpired(
  session: SsoSession,
  nowMs: number,
  skewMs: number = SESSION_EXPIRY_SKEW_MS,
): boolean {
  return nowMs + skewMs >= session.expiresAt;
}

export function identityOf(session: SsoSession): SsoIdentity {
  return {
    issuer: session.issuer,
    subject: session.subject,
    email: session.email,
    name: session.name,
    expiresAt: session.expiresAt,
  };
}
