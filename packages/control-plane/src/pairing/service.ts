/**
 * Mobile pairing: short-lived, single-use codes that bind one device to one
 * session, plus the device list and revoke operations behind it.
 *
 * Security properties this module owns:
 * - only the SHA-256 of a code's secret half is ever stored;
 * - a code is spent exactly once (the store's conditional update decides races);
 * - comparisons of the secret are constant-time over fixed-width digests;
 * - wrong secrets are counted per code and attempts are rate-limited per client;
 * - no code, session token or push token is ever handed to the logger.
 */

import { SlidingWindowLimiter } from "../http/rate-limit.ts";
import { newId, randomToken, safeEqual, sha256Hex } from "../lib/crypto.ts";
import type { PairedDeviceRow } from "../types.ts";
import type { PushRegistrationPort } from "./push.ts";
import type { PairingStore } from "./store.ts";

export const DEFAULT_PAIRING_TTL_SECONDS = 120;
export const MAX_PAIRING_TTL_SECONDS = 600;
export const DEFAULT_CODE_ATTEMPT_LIMIT = 5;
export const DEFAULT_REDEEM_LIMIT = 10;
export const DEFAULT_REDEEM_WINDOW_MS = 60_000;
export const MAX_DEVICE_NAME_LENGTH = 60;

export type PairingErrorCode =
  | "invalid_code"
  | "expired_code"
  | "code_used"
  | "rate_limited"
  | "invalid_device_name"
  | "device_not_found";

export class PairingError extends Error {
  readonly code: PairingErrorCode;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: PairingErrorCode, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "PairingError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Log fields are ids and fixed labels only; never a code, token or push token. */
export type PairingLogFields = Record<string, string | number | boolean | null>;

export interface PairingLogger {
  info(message: string, fields?: PairingLogFields): void;
  warn(message: string, fields?: PairingLogFields): void;
}

export const silentPairingLogger: PairingLogger = {
  info(): void {},
  warn(): void {},
};

/** Session issuance is a port so tests can prove revoke without HTTP cookies. */
export interface PairingSessionPort {
  issue(input: { userId: string; userAgent: string | null; now: Date }): {
    sessionId: string;
    token: string;
    csrfToken: string;
    expiresAt: string;
  };
  revoke(sessionId: string, now: Date): void;
}

/** Optional overrides wired from `createApp`; production uses the defaults. */
export interface PairingDeps {
  store?: PairingStore;
  sessions?: PairingSessionPort;
  push?: PushRegistrationPort;
  logger?: PairingLogger;
  ttlSeconds?: number;
  codeAttemptLimit?: number;
  redeemLimit?: number;
  redeemWindowMs?: number;
  /**
   * Redeem limiter built by the route slice with the repository-backed store
   * (`limiterFor` in `http/rate-limit.ts`), so a restart does not hand out a
   * fresh redeem budget. Absent in unit tests and hand-built services, which
   * keep the in-process limiter.
   */
  redeemLimiter?: SlidingWindowLimiter;
}

export interface PairingServiceOptions extends PairingDeps {
  store: PairingStore;
  sessions: PairingSessionPort;
  now?: () => Date;
}

export interface RedeemedPairing {
  device: PairedDeviceRow;
  sessionToken: string;
  csrfToken: string;
  sessionExpiresAt: string;
}

interface ParsedPairingCode {
  id: string;
  secret: string;
}

/**
 * Codes are `<pairing id>.<secret>`. The id is a public lookup handle (like a
 * token prefix); the secret is 32 random bytes and is compared in constant time.
 */
export function parsePairingCode(code: string): ParsedPairingCode | null {
  const trimmed = code.trim();
  const dot = trimmed.indexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return null;
  const id = trimmed.slice(0, dot);
  const secret = trimmed.slice(dot + 1);
  if (!id.startsWith("pair_") || secret.length < 16) return null;
  return { id, secret };
}

export function normalizeDeviceName(raw: string | undefined, fallback = "Mobile device"): string {
  const collapsed = (raw ?? "").replace(/\s+/g, " ").trim();
  const name = collapsed || fallback;
  if (!name) throw new PairingError("invalid_device_name", "A device name is required");
  if (name.length > MAX_DEVICE_NAME_LENGTH) {
    throw new PairingError(
      "invalid_device_name",
      `Device name must be ${MAX_DEVICE_NAME_LENGTH} characters or fewer`,
    );
  }
  return name;
}

function normalizePlatform(raw: string | undefined): string | null {
  const platform = (raw ?? "").trim().toLowerCase();
  if (!platform) return null;
  return platform.slice(0, 40);
}

function clampTtl(ttlSeconds: number | undefined): number {
  const ttl = Math.trunc(ttlSeconds ?? DEFAULT_PAIRING_TTL_SECONDS);
  if (!Number.isFinite(ttl) || ttl <= 0) return DEFAULT_PAIRING_TTL_SECONDS;
  return Math.min(ttl, MAX_PAIRING_TTL_SECONDS);
}

export class PairingService {
  private readonly store: PairingStore;
  private readonly sessions: PairingSessionPort;
  private readonly push: PushRegistrationPort;
  private readonly now: () => Date;
  private readonly ttlSeconds: number;
  private readonly codeAttemptLimit: number;
  private readonly logger: PairingLogger;
  private readonly redeemLimiter: SlidingWindowLimiter;
  private readonly redeemWindowMs: number;

  constructor(options: PairingServiceOptions) {
    this.store = options.store;
    this.sessions = options.sessions;
    this.push = options.push ?? { unregister: () => {} };
    this.now = options.now ?? (() => new Date());
    this.ttlSeconds = clampTtl(options.ttlSeconds);
    this.codeAttemptLimit = Math.max(1, options.codeAttemptLimit ?? DEFAULT_CODE_ATTEMPT_LIMIT);
    this.logger = options.logger ?? silentPairingLogger;
    this.redeemWindowMs = options.redeemWindowMs ?? DEFAULT_REDEEM_WINDOW_MS;
    // The route slice injects a limiter backed by the repository so redeem
    // budgets survive a restart; without one the limiter stays in-process.
    this.redeemLimiter =
      options.redeemLimiter ??
      new SlidingWindowLimiter(
        Math.max(1, options.redeemLimit ?? DEFAULT_REDEEM_LIMIT),
        this.redeemWindowMs,
      );
  }

  /** Mint a code for one user; the raw value leaves once and only its hash is stored. */
  createCode(input: { userId: string; deviceName?: string; platform?: string }): {
    code: string;
    expiresAt: string;
  } {
    const now = this.now();
    const id = newId("pair");
    const secret = randomToken(32);
    const expiresAt = new Date(now.getTime() + this.ttlSeconds * 1000).toISOString();
    const record = this.store.insertCode({
      id,
      codeHash: sha256Hex(secret),
      userId: input.userId,
      deviceName: normalizeDeviceName(input.deviceName),
      platform: normalizePlatform(input.platform),
      createdAt: now.toISOString(),
      expiresAt,
    });
    this.logger.info("pairing code created", { pairingId: record.id });
    return { code: `${id}.${secret}`, expiresAt };
  }

  /** Spend a code once: TTL, replay, per-code attempts and per-client rate limit all apply. */
  async redeem(input: {
    code: string;
    clientKey: string;
    deviceName?: string;
    platform?: string;
    pushToken?: string;
    userAgent?: string | null;
  }): Promise<RedeemedPairing> {
    const now = this.now();
    if (!this.redeemLimiter.take(input.clientKey, now.getTime())) {
      throw new PairingError(
        "rate_limited",
        "Too many pairing attempts; try again shortly.",
        Math.ceil(this.redeemWindowMs / 1000),
      );
    }

    const parsed = parsePairingCode(input.code);
    const record = parsed ? this.store.codeById(parsed.id) : undefined;
    if (!parsed || !record) throw new PairingError("invalid_code", "Pairing code is not valid");

    if (record.failedAttempts >= this.codeAttemptLimit) {
      throw new PairingError("rate_limited", "Too many attempts for this code; request a new one.", 60);
    }

    // Both sides are hex SHA-256 digests of equal width, so timingSafeEqual
    // compares the whole value. The length guard only ever sees public widths.
    if (!safeEqual(sha256Hex(parsed.secret), record.codeHash)) {
      const failures = this.store.recordFailedAttempt(record.id);
      this.logger.warn("pairing code rejected", { pairingId: record.id, reason: "mismatch", failures });
      if (failures >= this.codeAttemptLimit) {
        throw new PairingError("rate_limited", "Too many attempts for this code; request a new one.", 60);
      }
      throw new PairingError("invalid_code", "Pairing code is not valid");
    }

    if (record.redeemedAt) throw new PairingError("code_used", "Pairing code has already been used");
    if (Date.parse(record.expiresAt) <= now.getTime()) {
      throw new PairingError("expired_code", "Pairing code has expired; request a new one");
    }

    const issued = this.sessions.issue({ userId: record.userId, userAgent: input.userAgent ?? null, now });
    if (!this.store.consumeCode({ id: record.id, redeemedAt: now.toISOString(), sessionId: issued.sessionId })) {
      // Lost the race with another redeem: never leave the loser's session live.
      this.sessions.revoke(issued.sessionId, now);
      throw new PairingError("code_used", "Pairing code has already been used");
    }

    const device = this.store.insertDevice({
      id: newId("mdev"),
      userId: record.userId,
      name: normalizeDeviceName(input.deviceName, record.deviceName),
      platform: normalizePlatform(input.platform) ?? record.platform,
      sessionId: issued.sessionId,
      pushToken: input.pushToken ? input.pushToken.trim().slice(0, 512) : null,
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
    });
    this.redeemLimiter.forget(input.clientKey);
    this.logger.info("mobile device paired", { deviceId: device.id, userId: record.userId });
    return {
      device,
      sessionToken: issued.token,
      csrfToken: issued.csrfToken,
      sessionExpiresAt: issued.expiresAt,
    };
  }

  listDevices(userId: string): PairedDeviceRow[] {
    return this.store.listDevices(userId);
  }

  renameDevice(input: { userId: string; deviceId: string; name: string }): PairedDeviceRow {
    const now = this.now();
    const name = normalizeDeviceName(input.name, "");
    const device = this.store.renameDevice({
      id: input.deviceId,
      userId: input.userId,
      name,
      at: now.toISOString(),
    });
    if (!device) throw new PairingError("device_not_found", "Device not found");
    this.logger.info("mobile device renamed", { deviceId: device.id });
    return device;
  }

  /**
   * Revoke a device: its session dies first (the security boundary), then the
   * injected push adapter is told to drop the registration. A failing adapter
   * is logged and swallowed; it can never keep a session alive.
   */
  async revokeDevice(input: { userId: string; deviceId: string }): Promise<PairedDeviceRow> {
    const now = this.now();
    const device = this.store.deviceById(input.deviceId);
    if (!device || device.userId !== input.userId || device.revokedAt) {
      throw new PairingError("device_not_found", "Device not found");
    }
    const revoked = this.store.revokeDevice({
      id: device.id,
      userId: input.userId,
      at: now.toISOString(),
    });
    if (!revoked) throw new PairingError("device_not_found", "Device not found");

    if (revoked.sessionId) this.sessions.revoke(revoked.sessionId, now);
    try {
      await this.push.unregister({ deviceId: revoked.id, pushToken: revoked.pushToken });
    } catch {
      this.logger.warn("push unregistration failed after device revoke", { deviceId: revoked.id });
    } finally {
      this.store.clearPushToken(revoked.id);
    }
    this.logger.info("mobile device revoked", { deviceId: revoked.id });
    return { ...revoked, pushToken: null };
  }
}
