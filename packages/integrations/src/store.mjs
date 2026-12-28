import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildEntry, sha256, canonical } from './audit.mjs';

/**
 * Connection + audit store.
 *
 * Credentials exist in memory only long enough to encrypt; at rest the file
 * holds AES-GCM ciphertext bound to `providerId:connectionId`. The store is
 * a single JSON document written atomically (tmp + rename). That is a
 * deliberate v0 choice: auditable, backup-friendly, zero dependencies. The
 * interface (create/get/list/revoke/appendAudit) is the seam where a future
 * storage adapter can be added without touching callers; no Postgres adapter
 * exists today.
 *
 * Pass `file: null` for a purely in-memory store (tests, MCP stdio demos).
 */
export class StoreError extends Error {
  constructor(message, code = 'STORE_ERROR') {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

export function createStore({ file = null, vault, now = () => new Date().toISOString() } = {}) {
  if (!vault) throw new StoreError('store requires a vault');
  let state = { version: 1, connections: [], audit: [], usedApprovals: [] };
  let loaded = file === null;

  const aadFor = (providerId, connectionId) => `${providerId}:${connectionId}`;

  async function ensureLoaded() {
    if (loaded) return;
    try {
      const raw = await readFile(file, 'utf8');
      state = JSON.parse(raw);
      // Backfill for store files written before SEC-GAP-1.
      if (!Array.isArray(state.usedApprovals)) state.usedApprovals = [];
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      state = { version: 1, connections: [], audit: [], usedApprovals: [] };
    }
    loaded = true;
  }

  async function persist() {
    if (file === null) return;
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  }

  /**
   * Mandate guard (T-317/T-318): caps must be finite non-negative numbers
   * when present, so a malformed mandate cannot silently disable itself
   * (e.g. a string cap that policy would treat as unset). Absent mandate
   * or absent fields keep the pre-T-317 behaviour exactly.
   */
  function validateMandate(mandate) {
    if (mandate === null || mandate === undefined) return null;
    if (typeof mandate !== 'object' || Array.isArray(mandate)) {
      throw new StoreError('mandate must be an object', 'VALIDATION');
    }
    for (const field of ['maxSingleAmount', 'maxDailyAmount', 'maxMonthlyAmount', 'fourEyesThreshold', 'approvalTtlSeconds']) {
      const value = mandate[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (field === 'approvalTtlSeconds' && value === 0)) {
        throw new StoreError(`mandate.${field} must be a finite non-negative number`, 'VALIDATION');
      }
    }
    if (mandate.currency !== undefined && mandate.currency !== null && typeof mandate.currency !== 'string') {
      throw new StoreError('mandate.currency must be a string', 'VALIDATION');
    }
    return mandate;
  }

  /**
   * Allow-list guard (SEC-GAP-1): `null` = unrestricted (backward compat),
   * an array (including explicit `[]`, which policy treats as deny-all for
   * write/spend) must contain non-empty tool-id strings.
   */
  function validateAllowedTools(allowedTools) {
    if (allowedTools === null || allowedTools === undefined) return null;
    if (!Array.isArray(allowedTools) || allowedTools.some((t) => typeof t !== 'string' || t.length === 0)) {
      throw new StoreError('allowedTools must be an array of tool id strings, or null for unrestricted', 'VALIDATION');
    }
    return allowedTools;
  }

  function redact(conn) {
    const { encryptedCredential, ...rest } = conn;
    return { ...rest, hasCredential: Boolean(encryptedCredential) };
  }

  return {
    async init() {
      await ensureLoaded();
      return this;
    },

    async createConnection({ providerId, label, credential, allowedTools = null, mandate = null }) {
      await ensureLoaded();
      if (!providerId) throw new StoreError('providerId is required', 'VALIDATION');
      if (!credential || typeof credential.secret !== 'string' || credential.secret.length === 0) {
        throw new StoreError('credential.secret is required', 'VALIDATION');
      }
      const id = randomUUID();
      const record = {
        kind: credential.kind ?? 'bearer',
        secret: credential.secret,
        refreshToken: credential.refreshToken ?? null,
        expiresAt: credential.expiresAt ?? null,
        clientId: credential.clientId ?? null,
        clientSecret: credential.clientSecret ?? null,
      };
      const conn = {
        id,
        providerId,
        label: label ?? providerId,
        createdAt: now(),
        revoked: false,
        allowedTools: validateAllowedTools(allowedTools),
        mandate: validateMandate(mandate),
        encryptedCredential: vault.encrypt(JSON.stringify(record), aadFor(providerId, id)),
      };
      state.connections.push(conn);
      await persist();
      return redact(conn);
    },

    /** Internal only: decrypted credential for the executor. Never serialize this. */
    async getDecryptedConnection(id) {
      await ensureLoaded();
      const conn = state.connections.find((c) => c.id === id);
      if (!conn) return null;
      const plaintext = vault.decrypt(conn.encryptedCredential, aadFor(conn.providerId, conn.id));
      return { ...conn, credential: JSON.parse(plaintext) };
    },

    async getConnection(id) {
      await ensureLoaded();
      const conn = state.connections.find((c) => c.id === id);
      return conn ? redact(conn) : null;
    },

    async listConnections(providerId = null) {
      await ensureLoaded();
      return state.connections
        .filter((c) => providerId === null || c.providerId === providerId)
        .map(redact);
    },

    async revokeConnection(id) {
      await ensureLoaded();
      const conn = state.connections.find((c) => c.id === id);
      if (!conn) return null;
      conn.revoked = true;
      await persist();
      return redact(conn);
    },

    async updateCredential(id, credential) {
      await ensureLoaded();
      const conn = state.connections.find((c) => c.id === id);
      if (!conn) throw new StoreError('no such connection', 'NOT_FOUND');
      conn.encryptedCredential = vault.encrypt(
        JSON.stringify(credential),
        aadFor(conn.providerId, conn.id),
      );
      await persist();
      return redact(conn);
    },

    async appendAudit(fields) {
      await ensureLoaded();
      const prev = state.audit[state.audit.length - 1];
      const entry = buildEntry(state.audit.length + 1, prev ? prev.hash : 'GENESIS', {
        ts: now(),
        argsHash: fields.args ? sha256(canonical(fields.args)) : null,
        resultHash: fields.result !== undefined && fields.result !== null
          ? sha256(typeof fields.result === 'string' ? fields.result : canonical(fields.result))
          : null,
        ...fields,
        args: undefined,
        result: undefined,
      });
      state.audit.push(entry);
      await persist();
      return entry;
    },

    async listAudit() {
      await ensureLoaded();
      return [...state.audit];
    },

    /** SEC-GAP-1: has this approval `jti` already been consumed? */
    async hasUsedApproval(jti) {
      await ensureLoaded();
      return typeof jti === 'string' && state.usedApprovals.some((u) => u.jti === jti);
    },

    /**
     * SEC-GAP-1 single-use registry: record a `jti` as consumed.
     * Returns true when newly recorded, false when already present (or
     * the jti is invalid). Persisted in the same store document, so the
     * registry survives restart like the audit log.
     */
    async recordUsedApproval({ jti, approverId = null, agentId = null } = {}) {
      await ensureLoaded();
      if (typeof jti !== 'string' || jti.length === 0) return false;
      if (state.usedApprovals.some((u) => u.jti === jti)) return false;
      state.usedApprovals.push({ jti, approverId, agentId, usedAt: now() });
      await persist();
      return true;
    },
  };
}
