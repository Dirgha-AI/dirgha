/**
 * Per-session secret broker (DI8).
 *
 * Secrets are short-lived, scoped to one sandbox/session id, and materialized
 * only inside the sandbox via env, file (mode 0600), or pipe injection. The
 * broker keeps a redaction table for the lifetime of the lease so adapters can
 * scrub stdout/stderr, error strings, events, and serialized results before
 * they leave the sandbox boundary. Destroying the sandbox destroys its lease.
 */

import { randomBytes } from "node:crypto";
import { posix } from "node:path";

export type SecretInjectionMode = "env" | "file" | "pipe";

export interface SecretSpec {
  /** Logical name, `[A-Za-z0-9_.-]{1,64}`. */
  name: string;
  /** Explicit secret value; omitted means a fresh random 256-bit value. */
  value?: string;
  /** Where the secret is injected inside the sandbox. Defaults to `env`. */
  mode?: SecretInjectionMode;
  /** Env var name, absolute file path, or pipe name. Defaults by mode. */
  target?: string;
  /** Per-secret TTL in ms; defaults to broker default, capped at broker max. */
  ttlMs?: number;
}

export interface IssuedSecret {
  name: string;
  mode: SecretInjectionMode;
  target: string;
  value: string;
  expiresAt: number;
}

export interface MaterializedSecretFile {
  path: string;
  content: string;
  mode: number;
}

export interface MaterializedSecrets {
  env: Record<string, string>;
  files: MaterializedSecretFile[];
  pipes: Record<string, string>;
}

export class SecretBrokerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SecretBrokerError";
    this.code = code;
  }
}

export class SecretExpiredError extends SecretBrokerError {
  constructor(sessionId: string) {
    super("secret_expired", `Secrets for session "${sessionId}" have expired`);
  }
}

export class SecretLeaseDestroyedError extends SecretBrokerError {
  constructor(sessionId: string) {
    super("secret_lease_destroyed", `Secrets for session "${sessionId}" were destroyed`);
  }
}

const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ENV_TARGET_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PIPE_TARGET_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_TTL_MS = 60 * 60 * 1000;
const MAX_SECRET_BYTES = 64 * 1024;

function validateFilePath(path: string): string {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) {
    throw new SecretBrokerError("secret_invalid_target", "Secret file target must be a non-empty path");
  }
  if (path.includes("\0")) {
    throw new SecretBrokerError("secret_invalid_target", "Secret file target contains NUL");
  }
  if (!path.startsWith("/")) {
    throw new SecretBrokerError("secret_invalid_target", "Secret file target must be an absolute path");
  }
  const normalized = posix.normalize(path);
  if (normalized === "/" || normalized.split("/").includes("..")) {
    throw new SecretBrokerError("secret_invalid_target", "Secret file target is not a safe file path");
  }
  return normalized;
}

function validateEnvTarget(target: string): string {
  if (!ENV_TARGET_RE.test(target)) {
    throw new SecretBrokerError(
      "secret_invalid_target",
      "Secret env target must be a valid environment variable name",
    );
  }
  return target;
}

function validatePipeTarget(target: string): string {
  if (!PIPE_TARGET_RE.test(target)) {
    throw new SecretBrokerError("secret_invalid_target", "Secret pipe target has invalid characters");
  }
  return target;
}

interface SecretRecord extends IssuedSecret {
  variants: string[];
}

function buildVariants(value: string): string[] {
  const variants = new Set<string>([value]);
  if (value.length >= 4) {
    variants.add(encodeURIComponent(value));
    variants.add(Buffer.from(value, "utf8").toString("base64"));
    variants.add(Buffer.from(value, "utf8").toString("base64url"));
    variants.add(Buffer.from(value, "utf8").toString("hex"));
  }
  return [...variants].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface SecretBrokerOptions {
  clock?: () => number;
  defaultTtlMs?: number;
  maxTtlMs?: number;
}

export class SecretLease {
  readonly sessionId: string;
  readonly expiresAt: number;
  private records: Map<string, SecretRecord>;
  private destroyed = false;
  private readonly clock: () => number;
  private readonly onDestroy: (sessionId: string, lease: SecretLease) => void;

  constructor(
    sessionId: string,
    records: Map<string, SecretRecord>,
    expiresAt: number,
    clock: () => number,
    onDestroy: (sessionId: string, lease: SecretLease) => void,
  ) {
    this.sessionId = sessionId;
    this.records = records;
    this.expiresAt = expiresAt;
    this.clock = clock;
    this.onDestroy = onDestroy;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  get isExpired(): boolean {
    return this.clock() >= this.expiresAt;
  }

  get size(): number {
    return this.destroyed ? 0 : this.records.size;
  }

  /** Materialize values for injection inside the sandbox only. */
  materialize(): MaterializedSecrets {
    if (this.destroyed) throw new SecretLeaseDestroyedError(this.sessionId);
    if (this.isExpired) throw new SecretExpiredError(this.sessionId);
    const env: Record<string, string> = {};
    const files: MaterializedSecretFile[] = [];
    const pipes: Record<string, string> = {};
    for (const record of this.records.values()) {
      if (record.mode === "env") env[record.target] = record.value;
      else if (record.mode === "file") {
        files.push({ path: record.target, content: record.value, mode: 0o600 });
      } else pipes[record.target] = record.value;
    }
    return { env, files, pipes };
  }

  /** List issued secret metadata (never values). */
  describe(): Array<Omit<IssuedSecret, "value">> {
    if (this.destroyed) return [];
    return [...this.records.values()].map(({ name, mode, target, expiresAt }) => ({
      name,
      mode,
      target,
      expiresAt,
    }));
  }

  /** Replace every raw/encoded occurrence of a lease secret with `[redacted]`. */
  redact(text: string): string {
    if (typeof text !== "string" || text.length === 0 || this.destroyed) return text;
    const variants = new Set<string>();
    for (const record of this.records.values()) {
      for (const variant of record.variants) variants.add(variant);
    }
    if (variants.size === 0) return text;
    const pattern = [...variants].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
    return text.replace(new RegExp(pattern, "g"), "[redacted]");
  }

  /** Deep-redact strings in a JSON-like value; never mutates the input. */
  redactDeep<T>(value: T): T {
    if (this.destroyed) return value;
    const seen = new WeakMap<object, unknown>();
    const walk = (input: unknown): unknown => {
      if (typeof input === "string") return this.redact(input);
      if (input === null || typeof input !== "object") return input;
      if (input instanceof Error) {
        const next = new Error(this.redact(input.message));
        next.name = input.name;
        return next;
      }
      if (seen.has(input)) return seen.get(input);
      if (Array.isArray(input)) {
        const out: unknown[] = [];
        seen.set(input, out);
        for (const item of input) out.push(walk(item));
        return out;
      }
      const out: Record<string, unknown> = {};
      seen.set(input, out);
      for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
        out[key] = walk(val);
      }
      return out;
    };
    return walk(value) as T;
  }

  /** Destroy all secret material for this session. Idempotent. */
  destroy(): number {
    if (this.destroyed) return 0;
    const count = this.records.size;
    for (const record of this.records.values()) {
      record.value = "";
      record.variants = [];
    }
    this.records.clear();
    this.destroyed = true;
    this.onDestroy(this.sessionId, this);
    return count;
  }
}

export class SecretBroker {
  private readonly leases = new Map<string, SecretLease>();
  private readonly clock: () => number;
  private readonly defaultTtlMs: number;
  private readonly maxTtlMs: number;

  constructor(options: SecretBrokerOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
    this.maxTtlMs = options.maxTtlMs ?? MAX_TTL_MS;
    if (!(this.defaultTtlMs > 0) || !(this.maxTtlMs > 0)) {
      throw new SecretBrokerError("secret_broker_config", "TTL values must be positive");
    }
    if (this.defaultTtlMs > this.maxTtlMs) {
      throw new SecretBrokerError("secret_broker_config", "default TTL exceeds max TTL");
    }
  }

  issue(sessionId: string, specs: SecretSpec[]): SecretLease {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new SecretBrokerError("secret_invalid_session", "Session id must be non-empty");
    }
    const existing = this.leases.get(sessionId);
    if (existing && !existing.isDestroyed) {
      throw new SecretBrokerError(
        "secret_session_exists",
        `Session "${sessionId}" already has an active secret lease`,
      );
    }
    if (!Array.isArray(specs) || specs.length === 0) {
      throw new SecretBrokerError("secret_invalid_spec", "At least one secret spec is required");
    }
    const now = this.clock();
    const records = new Map<string, SecretRecord>();
    let leaseExpiresAt = now;
    for (const spec of specs) {
      if (!spec || typeof spec !== "object") {
        throw new SecretBrokerError("secret_invalid_spec", "Secret spec must be an object");
      }
      if (typeof spec.name !== "string" || !NAME_RE.test(spec.name)) {
        throw new SecretBrokerError("secret_invalid_name", "Secret name has invalid characters");
      }
      if (records.has(spec.name)) {
        throw new SecretBrokerError("secret_duplicate_name", `Duplicate secret name "${spec.name}"`);
      }
      const mode: SecretInjectionMode = spec.mode ?? "env";
      if (mode !== "env" && mode !== "file" && mode !== "pipe") {
        throw new SecretBrokerError("secret_invalid_mode", `Unknown secret injection mode: ${String(mode)}`);
      }
      let target: string;
      if (mode === "env") {
        target = validateEnvTarget(spec.target ?? spec.name);
      } else if (mode === "file") {
        target = validateFilePath(spec.target ?? `/run/secrets/${spec.name}`);
      } else {
        target = validatePipeTarget(spec.target ?? spec.name);
      }
      let value: string;
      if (spec.value === undefined) {
        value = randomBytes(32).toString("base64url");
      } else {
        if (typeof spec.value !== "string" || spec.value.length === 0) {
          throw new SecretBrokerError("secret_invalid_value", "Secret value must be a non-empty string");
        }
        if (Buffer.byteLength(spec.value, "utf8") > MAX_SECRET_BYTES) {
          throw new SecretBrokerError("secret_invalid_value", "Secret value exceeds size limit");
        }
        value = spec.value;
      }
      const ttlMs = spec.ttlMs ?? this.defaultTtlMs;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new SecretBrokerError("secret_invalid_ttl", "Secret TTL must be a positive number");
      }
      const expiresAt = now + Math.min(ttlMs, this.maxTtlMs);
      leaseExpiresAt = Math.max(leaseExpiresAt, expiresAt);
      records.set(spec.name, {
        name: spec.name,
        mode,
        target,
        value,
        expiresAt,
        variants: buildVariants(value),
      });
    }
    const lease = new SecretLease(
      sessionId,
      records,
      leaseExpiresAt,
      this.clock,
      (id, destroyedLease) => {
        if (this.leases.get(id) === destroyedLease) this.leases.delete(id);
      },
    );
    this.leases.set(sessionId, lease);
    return lease;
  }

  get(sessionId: string): SecretLease | undefined {
    const lease = this.leases.get(sessionId);
    return lease && !lease.isDestroyed ? lease : undefined;
  }

  has(sessionId: string): boolean {
    return this.get(sessionId) !== undefined;
  }

  redact(sessionId: string, text: string): string {
    const lease = this.leases.get(sessionId);
    return lease ? lease.redact(text) : text;
  }

  redactDeep<T>(sessionId: string, value: T): T {
    const lease = this.leases.get(sessionId);
    return lease ? lease.redactDeep(value) : value;
  }

  destroy(sessionId: string): number {
    const lease = this.leases.get(sessionId);
    if (!lease) return 0;
    const count = lease.destroy();
    this.leases.delete(sessionId);
    return count;
  }

  /** Number of active secret entries, optionally scoped to one session. */
  activeSecretCount(sessionId?: string): number {
    if (sessionId !== undefined) return this.get(sessionId)?.size ?? 0;
    let total = 0;
    for (const lease of this.leases.values()) total += lease.size;
    return total;
  }

  activeSessionCount(): number {
    return this.leases.size;
  }

  destroyAll(): number {
    let total = 0;
    for (const lease of [...this.leases.values()]) total += lease.destroy();
    this.leases.clear();
    return total;
  }
}
