/**
 * Durable S2 ticket-nonce ledger for the local approval store (UN4).
 *
 * An S2 approval ticket is single-use: its `nonce` may count in exactly one
 * quorum vote, ever. The control plane gets that guarantee from a partial
 * unique index on `approval_votes.ticket_nonce`; the local store gets it from
 * its append-only decision log. Every counted vote persists the exact ticket
 * that was verified inside the same hash-chained `decision` event as the vote,
 * so the log IS the ledger: replaying it reconstructs every spent nonce, and
 * nothing has to be written twice (the nonce entry and the decision cannot
 * disagree after a crash). No secret key material is stored here or anywhere
 * in the ledger; only the public ticket metadata (nonce, approver id) that the
 * signed ticket already carries.
 *
 * Fail-closed rules:
 *  - a ticket on a quorum record that is not an object with the
 *    `lokahi.s2.v1` version, a non-empty `nonce` and a non-empty `approverId`
 *    is corrupt ledger data, not "no nonce";
 *  - a nonce that appears in two distinct votes is a duplicate: the one-use
 *    invariant is already broken, so callers must refuse rather than pick one;
 *  - the same vote is only counted once even though a final quorum vote is
 *    persisted both as `decision` and as the last element of `votes`;
 *  - a broken hash chain is not trusted (the store checks it before reading
 *    the ledger for a decision).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalJson, type ApprovalDecision, type ApprovalRecord } from "./model.js";

/** Stable reasons for a ledger that cannot vouch for a nonce. */
export type ApprovalNonceLedgerReason =
  | "nonce_ledger_corrupt"
  | "nonce_ledger_duplicate"
  | "ticket_replayed";

export class ApprovalNonceLedgerError extends Error {
  readonly reason: ApprovalNonceLedgerReason;

  constructor(reason: ApprovalNonceLedgerReason, message: string) {
    super(message);
    this.name = "ApprovalNonceLedgerError";
    this.reason = reason;
  }
}

/** One spent nonce and the vote that spent it. Public metadata only. */
export interface NonceLedgerEntry {
  nonce: string;
  approvalId: string;
  approverId: string;
  /** Only an approve vote spends a nonce; a deny is a refusal. */
  outcome: "approve";
  idempotencyKey: string;
  decidedAt: string;
}

export interface NonceLedgerSnapshot {
  /** First vote seen for each nonce. */
  entries: Map<string, NonceLedgerEntry>;
  /** Nonces seen in more than one distinct vote, sorted. */
  duplicates: string[];
}

/**
 * Identity of one vote. A final quorum vote is stored twice on the record
 * (`decision` and the last `votes` element), so the ledger must treat those
 * two references as one vote, while two genuinely different votes that happen
 * to share a nonce stay distinct and become duplicates.
 */
function voteIdentity(approvalId: string, decision: ApprovalDecision, nonce: string): string {
  return canonicalJson([
    approvalId,
    nonce,
    typeof decision.outcome === "string" ? decision.outcome : "",
    typeof decision.decidedBy === "string" ? decision.decidedBy : "",
    typeof decision.decidedAt === "string" ? decision.decidedAt : "",
    typeof decision.idempotencyKey === "string" ? decision.idempotencyKey : "",
  ]);
}

function ticketUse(
  approvalId: string,
  decision: ApprovalDecision,
): { nonce: string; approverId: string } | null {
  const ticket = decision.ticket;
  if (ticket === undefined || ticket === null) return null;
  if (typeof ticket !== "object" || Array.isArray(ticket)) {
    throw new ApprovalNonceLedgerError(
      "nonce_ledger_corrupt",
      `approval ${approvalId} carries a non-object S2 ticket; refusing to read the nonce ledger`,
    );
  }
  const record = ticket as unknown as Record<string, unknown>;
  if (record.ticketVersion !== "lokahi.s2.v1") {
    throw new ApprovalNonceLedgerError(
      "nonce_ledger_corrupt",
      `approval ${approvalId} carries an S2 ticket with an unknown version; refusing to read the nonce ledger`,
    );
  }
  if (typeof record.nonce !== "string" || record.nonce.trim().length === 0) {
    throw new ApprovalNonceLedgerError(
      "nonce_ledger_corrupt",
      `approval ${approvalId} carries an S2 ticket without a nonce; refusing to read the nonce ledger`,
    );
  }
  if (typeof record.approverId !== "string" || record.approverId.trim().length === 0) {
    throw new ApprovalNonceLedgerError(
      "nonce_ledger_corrupt",
      `approval ${approvalId} carries an S2 ticket without an approver; refusing to read the nonce ledger`,
    );
  }
  return { nonce: record.nonce, approverId: record.approverId };
}

/**
 * Rebuild the spent-nonce ledger from the durable approval records (the
 * replayed state of the JSONL log, one latest record per approval).
 *
 * Only quorum records are read, and only approve votes spend a nonce: the
 * local store verifies S2 tickets on the quorum approve path, an unverified
 * ticket on the historic single-approver path must not be able to burn a
 * nonce, and a deny is a terminal refusal that needs no ticket (the control
 * plane persists no ticket nonce for it either).
 */
export function collectNonceLedger(records: Iterable<ApprovalRecord>): NonceLedgerSnapshot {
  const entries = new Map<string, NonceLedgerEntry>();
  const duplicates = new Set<string>();
  const seenVotes = new Set<string>();

  for (const record of records) {
    if (!record || typeof record !== "object" || typeof record.id !== "string") continue;
    if (!record.quorum) continue;
    const votes =
      record.votes === undefined || record.votes === null
        ? []
        : Array.isArray(record.votes)
          ? record.votes
          : null;
    if (votes === null) {
      throw new ApprovalNonceLedgerError(
        "nonce_ledger_corrupt",
        `approval ${record.id} carries a non-array votes field; refusing to read the nonce ledger`,
      );
    }
    const decisions: ApprovalDecision[] = [];
    if (record.decision) decisions.push(record.decision);
    decisions.push(...votes);
    for (const decision of decisions) {
      if (!decision || typeof decision !== "object") {
        throw new ApprovalNonceLedgerError(
          "nonce_ledger_corrupt",
          `approval ${record.id} carries a non-object vote; refusing to read the nonce ledger`,
        );
      }
      // A deny is a refusal: it never verifies a ticket and never spends one.
      if (decision.outcome !== "approve") continue;
      const use = ticketUse(record.id, decision);
      if (!use) continue;
      const identity = voteIdentity(record.id, decision, use.nonce);
      if (seenVotes.has(identity)) continue;
      seenVotes.add(identity);
      if (entries.has(use.nonce)) {
        duplicates.add(use.nonce);
        continue;
      }
      entries.set(use.nonce, {
        nonce: use.nonce,
        approvalId: record.id,
        approverId: use.approverId,
        outcome: "approve",
        idempotencyKey: typeof decision.idempotencyKey === "string" ? decision.idempotencyKey : "",
        decidedAt: typeof decision.decidedAt === "string" ? decision.decidedAt : "",
      });
    }
  }

  return { entries, duplicates: [...duplicates].sort() };
}

/**
 * Refuse a new vote whose ticket nonce was already spent. Throws on a
 * duplicated ledger (the one-use invariant is already broken and picking a
 * winner would hide it); returns the prior use for an ordinary replay.
 */
export function nonceUseIfSpent(snapshot: NonceLedgerSnapshot, nonce: string): NonceLedgerEntry | null {
  if (snapshot.duplicates.includes(nonce)) {
    throw new ApprovalNonceLedgerError(
      "nonce_ledger_duplicate",
      `S2 ticket nonce ${nonce} was recorded in more than one vote; refusing to spend it again`,
    );
  }
  return snapshot.entries.get(nonce) ?? null;
}
