import { createHmac, randomUUID } from 'node:crypto';
import { canonical } from './audit.mjs';
import { tokenMatches } from './vault.mjs';

/**
 * Signed approval records for four-eyes spend approval (T-318).
 *
 * Above a connection mandate's `fourEyesThreshold`, a spend needs an
 * approval record signed with the server-held approval key
 * (`DIRGHA_INTEGRATIONS_APPROVAL_KEY`, HMAC-SHA256 via `node:crypto` — no
 * new dependency, no hand-rolled crypto). The record binds who approved
 * (`approverId`), who requested (`agentId`), and exactly what was approved
 * (provider, tool, connection, amount) at `timestamp`. Verification fails
 * closed on: bad signature or binding mismatch (`APPROVAL_INVALID`),
 * approver === requesting agent (`SELF_APPROVAL`), or age beyond the TTL
 * (`APPROVAL_EXPIRED`).
 *
 * Records are minted out-of-band by operator/host tooling holding the key
 * (see `signApproval`) and presented by the requesting agent at execute
 * time. The gateway re-verifies the signature and re-derives the mandate
 * budget windows from the audit log at that moment, so an approval that
 * was valid when minted is still refused if the window has since filled.
 *
 * Single-use (SEC-GAP-1): every record carries a `jti` (random UUID minted
 * by `signApproval`, covered by the signature). Records without a `jti`
 * are invalid. The gateway consumes the `jti` in the store's persisted
 * used-approval registry at presentation — a second presentation is
 * denied `APPROVAL_REPLAYED` — so one approval cannot be replayed inside
 * its TTL. Verification here is stateless; the registry lives in the
 * gateway/store layer.
 */

/** Default approval lifetime when a mandate does not set `approvalTtlSeconds`. */
export const DEFAULT_APPROVAL_TTL_SECONDS = 900;

/** How far ahead of server time a record timestamp may be (clock skew). */
const CLOCK_SKEW_MS = 60_000;

const PAYLOAD_FIELDS = ['approverId', 'agentId', 'providerId', 'toolId', 'connectionId', 'amount', 'timestamp', 'jti'];

function keyBuffer(key) {
  if (Buffer.isBuffer(key)) return key;
  if (typeof key === 'string' && key.length > 0) return Buffer.from(key, 'utf8');
  return null;
}

function payloadOf(fields) {
  const payload = {};
  for (const field of PAYLOAD_FIELDS) payload[field] = fields[field] ?? null;
  return payload;
}

/** Mint a signed approval record. `fields` needs every PAYLOAD_FIELDS entry except `jti`, which is generated (random UUID) unless supplied. */
export function signApproval(fields, key) {
  const keyBuf = keyBuffer(key);
  if (!keyBuf) throw new Error('signApproval requires an approval key');
  for (const field of PAYLOAD_FIELDS) {
    if (field === 'jti') continue;
    if (fields?.[field] === undefined || fields?.[field] === null) {
      throw new Error(`signApproval: ${field} is required`);
    }
  }
  const payload = payloadOf({ ...fields, jti: fields?.jti ?? randomUUID() });
  const signature = createHmac('sha256', keyBuf).update(canonical(payload), 'utf8').digest('hex');
  return { ...payload, signature };
}

/**
 * Verify a record against the key and, when `expected` fields are supplied,
 * against the pending execution. Returns `{ ok: true }` or
 * `{ ok: false, code, reason }` with codes APPROVAL_INVALID,
 * APPROVAL_EXPIRED, SELF_APPROVAL, APPROVAL_KEY_NOT_CONFIGURED.
 */
export function verifyApproval(record, key, { now = new Date(), ttlSeconds = DEFAULT_APPROVAL_TTL_SECONDS, expected = {} } = {}) {
  const invalid = (reason) => ({ ok: false, code: 'APPROVAL_INVALID', reason });
  const keyBuf = keyBuffer(key);
  if (!keyBuf) return { ok: false, code: 'APPROVAL_KEY_NOT_CONFIGURED', reason: 'server has no approval signing key configured' };
  if (!record || typeof record !== 'object') return invalid('approval record is missing or malformed');
  for (const field of PAYLOAD_FIELDS) {
    if (record[field] === undefined || record[field] === null) return invalid(`approval record is missing ${field}`);
  }
  if (typeof record.signature !== 'string' || record.signature.length === 0) return invalid('approval record has no signature');

  const expectedSig = createHmac('sha256', keyBuf).update(canonical(payloadOf(record)), 'utf8').digest('hex');
  if (!tokenMatches(record.signature, expectedSig)) return invalid('approval signature does not verify');

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const tsMs = Date.parse(record.timestamp);
  if (Number.isNaN(tsMs)) return invalid(`approval timestamp is not a date: ${record.timestamp}`);
  const ttlMs = (typeof ttlSeconds === 'number' && Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : DEFAULT_APPROVAL_TTL_SECONDS) * 1000;
  if (tsMs > nowMs + CLOCK_SKEW_MS) return invalid('approval timestamp is in the future');
  if (nowMs - tsMs > ttlMs) {
    return { ok: false, code: 'APPROVAL_EXPIRED', reason: `approval from ${record.approverId} at ${record.timestamp} is older than the ${Math.round(ttlMs / 1000)}s approval TTL` };
  }

  if (record.approverId === record.agentId || (expected.agentId && record.approverId === expected.agentId)) {
    return { ok: false, code: 'SELF_APPROVAL', reason: `approver ${record.approverId} is the requesting agent; four-eyes approval requires a distinct approver` };
  }

  for (const field of ['agentId', 'providerId', 'toolId', 'connectionId', 'amount']) {
    if (expected[field] !== undefined && expected[field] !== null && record[field] !== expected[field]) {
      return invalid(`approval was issued for ${field}=${record[field]}, not ${expected[field]}`);
    }
  }
  return { ok: true };
}
