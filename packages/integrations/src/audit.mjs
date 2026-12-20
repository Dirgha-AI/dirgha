import { createHash } from 'node:crypto';

/**
 * Hash-chained audit log. Every policy decision and every execution is an
 * entry whose hash covers its content plus the previous entry's hash.
 * Tampering with history breaks the chain and `verifyChain` says where.
 * This is the verifiable receipt the rest of Dirgha is built around.
 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function hashEntry(entryWithoutHash) {
  return sha256(canonical(entryWithoutHash));
}

export function buildEntry(seq, prevHash, fields) {
  const entry = {
    seq,
    prevHash,
    ts: fields.ts,
    connectionId: fields.connectionId ?? null,
    providerId: fields.providerId ?? null,
    toolId: fields.toolId ?? null,
    access: fields.access ?? null,
    decision: fields.decision,
    reason: fields.reason ?? null,
    status: fields.status ?? null,
    // Upstream taxonomy code when the call reached the provider and failed,
    // or null on policy denials and successful calls. Older entries lack the
    // key and still verify (verifyChain hashes whatever keys are stored).
    errorCode: fields.errorCode ?? null,
    // T-317/T-318: spend amount + who requested / who approved, when the
    // decision carries them. Older entries lack these keys entirely and
    // still verify: verifyChain hashes whatever keys are stored.
    amount: fields.amount ?? null,
    agentId: fields.agentId ?? null,
    approverId: fields.approverId ?? null,
    // T-319: settlement evidence for executed spend, as one nested object
    // ({paymentId, paymentIdReason, currency, ruleIds, decisionSeq,
    // approvalRef}) or null on every non-settlement entry. Older entries
    // lack the key entirely and still verify, same as amount above.
    settlement: fields.settlement ?? null,
    argsHash: fields.argsHash ?? null,
    resultHash: fields.resultHash ?? null,
  };
  entry.hash = hashEntry(entry);
  return entry;
}

/** All settlement entries in a chain (entries whose `settlement` is set). */
export function listSettlements(entries) {
  return (entries ?? []).filter((entry) => entry.settlement !== null && entry.settlement !== undefined);
}

/** Settlement entries whose provider payment/transaction id matches exactly. */
export function findSettlementByPaymentId(entries, paymentId) {
  if (typeof paymentId !== 'string' || paymentId.length === 0) return [];
  return listSettlements(entries).filter((entry) => entry.settlement.paymentId === paymentId);
}

export function verifyChain(entries) {
  let prevHash = 'GENESIS';
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.seq !== i + 1) {
      return { valid: false, at: i, reason: `seq gap: expected ${i + 1}, got ${entry.seq}` };
    }
    if (entry.prevHash !== prevHash) {
      return { valid: false, at: i, reason: 'prevHash does not link to previous entry' };
    }
    const { hash, ...rest } = entry;
    if (hashEntry(rest) !== hash) {
      return { valid: false, at: i, reason: 'entry hash mismatch (content altered)' };
    }
    prevHash = hash;
  }
  return { valid: true, entries: entries.length };
}
