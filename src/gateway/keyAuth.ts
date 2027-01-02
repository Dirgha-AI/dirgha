/**
 * gateway/keyAuth.ts — multi-key gateway authentication with per-key tenant binding.
 *
 * Replaces the single shared DIRGHA_GATEWAY_TOKEN with named keys. Each key
 * stores only the SHA-256 hash of its token and binds the request to a tenant
 * id plus optional budget limits, so a caller can no longer pick another
 * tenant with the `x-dirgha-tenant` header. Every configured hash is compared
 * with `timingSafeEqual` (same constant-time pattern as auth.ts). Malformed
 * config refuses construction. The legacy single token is accepted on loopback
 * only and emits one deprecation warning.
 */import { createHash, timingSafeEqual } from 'node:crypto';
import { extractGatewayCredential } from './security.js';
import type { TenantLimit } from './observability/budget.js';

export interface GatewayKeyConfig {
  key_id: string;
  /** Lower-case hex SHA-256 of the raw bearer token (64 hex characters). */
  sha256_token_hash: string;
  tenant_id: string;
  /** Optional per-key budget limits (requests/windowMs/tokenBudget/usdBudget). */
  limits?: TenantLimit;
}

export interface GatewayKeyAuthConfig {
  keys: readonly GatewayKeyConfig[];
  /** Legacy single DIRGHA_GATEWAY_TOKEN, accepted on loopback only. */
  legacyToken?: string;
  /** One-time deprecation warning sink (defaults to console.warn). */
  warn?: (message: string) => void;
}

export type KeyAuthFailure =
  | 'missing_token'
  | 'unknown_key'
  | 'legacy_not_loopback'
  | 'no_keys_configured';

export type KeyAuthResult =
  | { ok: true; keyId: string; tenantId: string; limits?: TenantLimit; legacy: boolean }
  | { ok: false; reason: KeyAuthFailure };

export class KeyAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyAuthConfigError';
  }
}

const HASH_RE = /^[0-9a-f]{64}$/;

/** SHA-256 hex digest of a raw gateway token (the only form stored in config). */
export function hashGatewayToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validLimit(raw: unknown): TenantLimit | undefined {
  if (!isRecord(raw)) return undefined;
  const { requests, windowMs, tokenBudget, usdBudget } = raw;
  if (typeof requests !== 'number' || !Number.isFinite(requests) || requests < 0) return undefined;
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) return undefined;
  if (tokenBudget !== undefined && (typeof tokenBudget !== 'number' || !Number.isFinite(tokenBudget) || tokenBudget < 0)) {
    return undefined;
  }
  if (usdBudget !== undefined && (typeof usdBudget !== 'number' || !Number.isFinite(usdBudget) || usdBudget < 0)) {
    return undefined;
  }
  const limit: TenantLimit = { requests: Math.floor(requests), windowMs: Math.floor(windowMs) };
  if (tokenBudget !== undefined) limit.tokenBudget = Math.floor(tokenBudget);
  if (usdBudget !== undefined) limit.usdBudget = usdBudget;
  return limit;
}

/**
 * Parse and validate a gateway key list (array or `{ keys: [...] }`).
 * Returns undefined when any entry is malformed so startup fails closed.
 */
export function parseGatewayKeys(raw: unknown): GatewayKeyConfig[] | undefined {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.keys) ? raw.keys : undefined;
  if (!list || list.length === 0) return undefined;
  const keys: GatewayKeyConfig[] = [];
  const seenIds = new Set<string>();
  for (const entry of list) {
    if (!isRecord(entry)) return undefined;
    const keyId = typeof entry.key_id === 'string' ? entry.key_id.trim() : '';
    const hash = typeof entry.sha256_token_hash === 'string' ? entry.sha256_token_hash.trim().toLowerCase() : '';
    const tenantId = typeof entry.tenant_id === 'string' ? entry.tenant_id.trim() : '';
    if (!keyId || seenIds.has(keyId)) return undefined;
    if (!HASH_RE.test(hash) || !tenantId) return undefined;
    const key: GatewayKeyConfig = { key_id: keyId, sha256_token_hash: hash, tenant_id: tenantId };
    if (entry.limits !== undefined) {
      const limit = validLimit(entry.limits);
      if (!limit) return undefined;
      key.limits = limit;
    }
    seenIds.add(keyId);
    keys.push(key);
  }
  return keys;
}

/** True for IPv4/IPv6 loopback peer addresses (including IPv4-mapped IPv6). */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.trim().toLowerCase();
  return value === '::1' || value.startsWith('127.') || value.startsWith('::ffff:127.');
}

export class GatewayKeyAuthenticator {
  private readonly keys: readonly GatewayKeyConfig[];
  private readonly legacyToken?: string;
  private readonly warn: (message: string) => void;
  private legacyWarned = false;

  constructor(config: GatewayKeyAuthConfig) {
    this.keys = config.keys ?? [];
    this.legacyToken = config.legacyToken || undefined;
    this.warn = config.warn ?? ((message: string) => console.warn(message));
    const seen = new Set<string>();
    for (const key of this.keys) {
      if (!key.key_id || seen.has(key.key_id)) {
        throw new KeyAuthConfigError(`duplicate or empty key_id: ${key.key_id}`);
      }
      if (!HASH_RE.test(key.sha256_token_hash)) {
        throw new KeyAuthConfigError(`key ${key.key_id} sha256_token_hash must be 64 lower-case hex characters`);
      }
      if (!key.tenant_id) throw new KeyAuthConfigError(`key ${key.key_id} requires tenant_id`);
      seen.add(key.key_id);
    }
  }

  /** Whether any credential source is configured (false = authentication off). */
  enabled(): boolean {
    return this.keys.length > 0 || Boolean(this.legacyToken);
  }

  /** Read-only view of configured named keys (for per-key budget limit wiring). */
  configuredKeys(): readonly GatewayKeyConfig[] {
    return this.keys;
  }

  /**
   * Authenticate one request. `remoteAddress` is the socket peer address
   * (`req.socket.remoteAddress`); the legacy token is refused outside loopback.
   */
  authenticate(
    headers: { authorization?: string | string[]; 'x-api-key'?: string | string[] },
    options: { remoteAddress?: string } = {},
  ): KeyAuthResult {
    if (!this.enabled()) return { ok: false, reason: 'no_keys_configured' };
    const presented = extractGatewayCredential(headers as Parameters<typeof extractGatewayCredential>[0]);
    if (!presented) return { ok: false, reason: 'missing_token' };
    const presentedHash = createHash('sha256').update(presented, 'utf8').digest();
    let matched: GatewayKeyConfig | undefined;
    for (const key of this.keys) {
      const expected = Buffer.from(key.sha256_token_hash, 'hex');
      if (expected.length === presentedHash.length && timingSafeEqual(expected, presentedHash)) {
        matched = key;
      }
    }
    if (matched) {
      return {
        ok: true,
        keyId: matched.key_id,
        tenantId: matched.tenant_id,
        ...(matched.limits ? { limits: matched.limits } : {}),
        legacy: false,
      };
    }
    if (this.legacyToken) {
      const legacyHash = createHash('sha256').update(this.legacyToken, 'utf8').digest();
      if (timingSafeEqual(legacyHash, presentedHash)) {
        if (!isLoopbackAddress(options.remoteAddress)) {
          return { ok: false, reason: 'legacy_not_loopback' };
        }
        if (!this.legacyWarned) {
          this.legacyWarned = true;
          this.warn(
            'DIRGHA_GATEWAY_TOKEN is deprecated: the single shared token is accepted on loopback only; configure DIRGHA_GATEWAY_KEYS with per-key tenant bindings.',
          );
        }
        return { ok: true, keyId: 'legacy', tenantId: 'default', legacy: true };
      }
    }
    return { ok: false, reason: 'unknown_key' };
  }
}

/**
 * Build an authenticator from `DIRGHA_GATEWAY_KEYS` (JSON key list) and the
 * legacy `DIRGHA_GATEWAY_TOKEN`. Returns undefined when neither is set;
 * throws KeyAuthConfigError on malformed JSON or keys (fail closed).
 */
export function gatewayKeyAuthFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): GatewayKeyAuthenticator | undefined {
  const rawKeys = env.DIRGHA_GATEWAY_KEYS;
  const legacyToken = env.DIRGHA_GATEWAY_TOKEN || undefined;
  if (!rawKeys && !legacyToken) return undefined;
  let keys: GatewayKeyConfig[] = [];
  if (rawKeys) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawKeys);
    } catch {
      throw new KeyAuthConfigError('DIRGHA_GATEWAY_KEYS is not valid JSON');
    }
    const validated = parseGatewayKeys(parsed);
    if (!validated) throw new KeyAuthConfigError('DIRGHA_GATEWAY_KEYS is malformed');
    keys = validated;
  }
  return new GatewayKeyAuthenticator({ keys, legacyToken });
}
