/**
 * Per-session secret broker for sandboxed command execution.
 *
 * Sandboxed children inherit whatever env the caller hands to
 * `SandboxAdapter.exec()`. Historically that env is `safeEnvironment()`
 * (sensitive host variables scrubbed) and the adapters pass it through
 * verbatim — so a command that genuinely needs a credential has no path
 * to get one, and nothing stops a caller from widening the host env
 * instead. This module makes the only sanctioned path explicit:
 *
 *   1. a caller registers a named secret scoped to a session id,
 *   2. a caller grants that secret to one invocation (tool call id),
 *      optionally with a TTL,
 *   3. `buildSandboxEnv()` merges only the actively granted values on
 *      top of the already-scrubbed base env for that one invocation.
 *
 * Storage is process memory only — no disk, no external vault, no OS
 * keyring. Losing the process loses the secrets; that is intended.
 *
 * Fail closed:
 *   - a missing, expired or revoked grant contributes nothing,
 *   - a grant naming an unregistered secret contributes nothing,
 *   - a granted name that would shadow a base env key throws instead of
 *     overwriting it (a secret must never rewrite PATH &c.),
 *   - secret values never appear in messages, errors or `toString()`.
 */

/** Env variable name shape: POSIX identifiers only. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type SecretBrokerErrorCode =
  | 'invalid_name'
  | 'invalid_value'
  | 'unknown_secret'
  | 'collision';

/**
 * Broker error. Carries the offending variable *name* and a stable code,
 * never the value — constructors below only ever receive names.
 */
export class SecretBrokerError extends Error {
  readonly code: SecretBrokerErrorCode;
  readonly secretName?: string;

  constructor(code: SecretBrokerErrorCode, message: string, secretName?: string) {
    super(message);
    this.name = 'SecretBrokerError';
    this.code = code;
    if (secretName !== undefined) this.secretName = secretName;
  }
}

export interface SecretBrokerOptions {
  /** Injectable clock for TTL tests. Default `Date.now`. */
  now?: () => number;
  /** Reject values larger than this many bytes. Default 64 KiB. */
  maxValueBytes?: number;
}

export interface RegisterSecretOptions {
  /** Milliseconds until the stored secret itself expires. */
  ttlMs?: number;
}

export interface GrantOptions {
  /** Milliseconds until the grant expires. */
  ttlMs?: number;
  /** Explicit grant id. Defaults to a generated one. */
  grantId?: string;
}

export type OmissionReason = 'expired' | 'revoked' | 'unknown_secret' | 'invalid_name';

export interface ResolveReport {
  /** Only the actively granted variables, ready to merge into a child env. */
  env: Record<string, string>;
  /** Names actually granted (sorted, for logs/tests; no values). */
  granted: string[];
  /** Names dropped with a machine-readable reason (never values). */
  omitted: Array<{ name: string; reason: OmissionReason }>;
}

interface SecretRecord {
  sessionId: string;
  name: string;
  value: string;
  expiresAt?: number;
}

interface GrantRecord {
  id: string;
  sessionId: string;
  invocationId: string;
  name: string;
  expiresAt?: number;
  revoked: boolean;
}

function keyOf(sessionId: string, name: string): string {
  return `${sessionId}\u0000${name}`;
}

function assertEnvName(name: string): void {
  if (typeof name !== 'string' || !ENV_NAME_RE.test(name)) {
    throw new SecretBrokerError(
      'invalid_name',
      `Invalid secret name: ${JSON.stringify(String(name)).slice(0, 80)}`,
    );
  }
}

/**
 * In-memory, session-scoped secret broker. Not a vault: no persistence,
 * no encryption at rest beyond process memory, no key rotation.
 */
export class SecretBroker {
  private readonly secrets = new Map<string, SecretRecord>();
  private readonly grants = new Map<string, GrantRecord>();
  private readonly now: () => number;
  private readonly maxValueBytes: number;
  private sequence = 0;

  constructor(opts: SecretBrokerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.maxValueBytes = opts.maxValueBytes ?? 64 * 1024;
  }

  /** Register (or replace) a named secret for one session. */
  register(
    sessionId: string,
    name: string,
    value: string,
    opts: RegisterSecretOptions = {},
  ): void {
    assertEnvName(name);
    if (typeof value !== 'string' || value.length === 0) {
      throw new SecretBrokerError('invalid_value', `Empty value for secret ${name}`, name);
    }
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > this.maxValueBytes) {
      throw new SecretBrokerError(
        'invalid_value',
        `Secret ${name} exceeds ${this.maxValueBytes} bytes`,
        name,
      );
    }
    const record: SecretRecord = { sessionId, name, value };
    if (opts.ttlMs !== undefined) {
      record.expiresAt = this.now() + Math.max(0, opts.ttlMs);
    }
    this.secrets.set(keyOf(sessionId, name), record);
  }

  /** True when a live (unexpired) secret exists for this session/name. */
  has(sessionId: string, name: string): boolean {
    const record = this.secrets.get(keyOf(sessionId, name));
    if (!record) return false;
    if (record.expiresAt !== undefined && this.now() >= record.expiresAt) return false;
    return true;
  }

  /**
   * Grant a registered secret to one invocation (tool/call id).
   * Throws `unknown_secret` when the secret is not registered for the
   * session, so a typo fails loudly instead of silently injecting nothing.
   */
  grant(
    sessionId: string,
    invocationId: string,
    name: string,
    opts: GrantOptions = {},
  ): string {
    assertEnvName(name);
    if (!this.has(sessionId, name)) {
      throw new SecretBrokerError(
        'unknown_secret',
        `No secret registered for ${name} in this session`,
        name,
      );
    }
    const id = opts.grantId ?? `grant-${++this.sequence}`;
    const record: GrantRecord = {
      id,
      sessionId,
      invocationId,
      name,
      revoked: false,
    };
    if (opts.ttlMs !== undefined) {
      record.expiresAt = this.now() + Math.max(0, opts.ttlMs);
    }
    this.grants.set(id, record);
    return id;
  }

  /** Revoke one grant by id. Returns false when the id is unknown. */
  revokeGrant(grantId: string): boolean {
    const record = this.grants.get(grantId);
    if (!record) return false;
    record.revoked = true;
    return true;
  }

  /** Revoke a grant by (session, invocation, name). Returns count revoked. */
  revokeGrantsFor(sessionId: string, invocationId: string, name?: string): number {
    let count = 0;
    for (const record of this.grants.values()) {
      if (record.sessionId !== sessionId) continue;
      if (record.invocationId !== invocationId) continue;
      if (name !== undefined && record.name !== name) continue;
      if (!record.revoked) {
        record.revoked = true;
        count += 1;
      }
    }
    return count;
  }

  /** Remove a secret and revoke every grant that referenced it. */
  revokeSecret(sessionId: string, name: string): boolean {
    const removed = this.secrets.delete(keyOf(sessionId, name));
    for (const record of this.grants.values()) {
      if (record.sessionId === sessionId && record.name === name) record.revoked = true;
    }
    return removed;
  }

  /** Drop every secret and grant for a session. Returns secrets removed. */
  clearSession(sessionId: string): number {
    let removed = 0;
    for (const [key, record] of this.secrets) {
      if (record.sessionId === sessionId) {
        this.secrets.delete(key);
        removed += 1;
      }
    }
    for (const [id, record] of this.grants) {
      if (record.sessionId === sessionId) this.grants.delete(id);
    }
    return removed;
  }

  /** Drop everything. Used on process teardown and in tests. */
  clear(): void {
    this.secrets.clear();
    this.grants.clear();
  }

  /**
   * Resolve the env a single invocation may see.
   *
   * Fail closed: unknown/expired/revoked grants are omitted with a reason
   * and never fall back to another session, invocation or host value.
   */
  resolveForInvocation(sessionId: string, invocationId: string): Record<string, string> {
    return this.resolveReport(sessionId, invocationId).env;
  }

  /** Same as `resolveForInvocation`, plus a value-free audit trail. */
  resolveReport(sessionId: string, invocationId: string): ResolveReport {
    const env: Record<string, string> = {};
    const granted: string[] = [];
    const omitted: Array<{ name: string; reason: OmissionReason }> = [];
    const seen = new Set<string>();
    const now = this.now();

    for (const record of this.grants.values()) {
      if (record.sessionId !== sessionId) continue;
      if (record.invocationId !== invocationId) continue;
      if (record.revoked) {
        omitted.push({ name: record.name, reason: 'revoked' });
        continue;
      }
      if (record.expiresAt !== undefined && now >= record.expiresAt) {
        omitted.push({ name: record.name, reason: 'expired' });
        continue;
      }
      const secret = this.secrets.get(keyOf(sessionId, record.name));
      if (!secret) {
        omitted.push({ name: record.name, reason: 'unknown_secret' });
        continue;
      }
      if (secret.expiresAt !== undefined && now >= secret.expiresAt) {
        omitted.push({ name: record.name, reason: 'expired' });
        continue;
      }
      if (!ENV_NAME_RE.test(record.name)) {
        omitted.push({ name: record.name, reason: 'invalid_name' });
        continue;
      }
      env[record.name] = secret.value;
      if (!seen.has(record.name)) {
        seen.add(record.name);
        granted.push(record.name);
      }
    }

    granted.sort();
    omitted.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { env, granted, omitted };
  }

  /**
   * Replace any registered secret value in `text` with `[redacted]`.
   * Defence in depth for error paths that might quote a child's output.
   */
  redact(text: string): string {
    let out = text;
    for (const record of this.secrets.values()) {
      if (record.value.length === 0) continue;
      out = out.split(record.value).join('[redacted]');
    }
    return out;
  }
}

export interface BuildSandboxEnvOptions {
  /** Already-scrubbed base env (typically `safeEnvironment()` output). */
  baseEnv: Record<string, string>;
  /** Broker to consult; when absent the base env is returned unchanged. */
  broker?: SecretBroker | null;
  sessionId?: string;
  /** Tool/call id for this one invocation. */
  invocationId?: string;
}

/**
 * Build the child env for one sandboxed invocation.
 *
 * With no broker (or no invocation id) this is a plain copy of the base
 * env — exactly the previous behaviour. With a broker it merges only the
 * actively granted variables and refuses to shadow an existing key.
 */
export function buildSandboxEnv(opts: BuildSandboxEnvOptions): Record<string, string> {
  const env: Record<string, string> = { ...opts.baseEnv };
  const { broker, sessionId, invocationId } = opts;
  if (!broker || sessionId === undefined || invocationId === undefined) {
    return env;
  }
  const grant = broker.resolveForInvocation(sessionId, invocationId);
  for (const [name, value] of Object.entries(grant)) {
    if (Object.prototype.hasOwnProperty.call(opts.baseEnv, name)) {
      throw new SecretBrokerError(
        'collision',
        `Brokered secret ${name} would shadow the base environment`,
        name,
      );
    }
    env[name] = value;
  }
  return env;
}
