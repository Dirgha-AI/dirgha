/**
 * Session vault: the redeem response's session token and CSRF token belong in
 * native secure storage (Keychain/Keystore through a Capacitor plugin), never
 * in localStorage. The store is a port; the default in-memory one is only for
 * tests and the connectivity fallback page.
 */

import type { PairingSession } from "./client.ts";

export interface SecureStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export class MemorySecureStore implements SecureStore {
  private readonly values = new Map<string, string>();

  async getItem(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.values.delete(key);
  }
}

function isSession(value: unknown): value is PairingSession {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.token === "string" &&
    record.token.length > 0 &&
    typeof record.csrfToken === "string" &&
    record.csrfToken.length > 0 &&
    typeof record.expiresAt === "string"
  );
}

export class PairingSessionVault {
  static readonly KEY = "dirgha.pairing.session";
  private readonly store: SecureStore;
  private readonly key: string;

  constructor(store: SecureStore, key: string = PairingSessionVault.KEY) {
    this.store = store;
    this.key = key;
  }

  async save(session: PairingSession): Promise<void> {
    await this.store.setItem(
      this.key,
      JSON.stringify({ token: session.token, csrfToken: session.csrfToken, expiresAt: session.expiresAt }),
    );
  }

  /** Returns null for absent, malformed or expired values (expired ones are cleared). */
  async load(nowMs: number = Date.now()): Promise<PairingSession | null> {
    const raw = await this.store.getItem(this.key);
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isSession(parsed)) return null;
    if (Date.parse(parsed.expiresAt) <= nowMs) {
      await this.clear();
      return null;
    }
    return parsed;
  }

  async clear(): Promise<void> {
    await this.store.removeItem(this.key);
  }
}
