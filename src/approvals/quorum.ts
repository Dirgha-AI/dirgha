/**
 * Quorum votes for the approval center.
 *
 * The m-of-n verifier itself lives in `src/safety/approval-contract.ts`
 * (`verifyUnifiedApproval`): digest-bound S2 tickets, distinct approver ids and
 * keys, requester/self-approval exclusion, expiry window, replay refusal. This
 * module is the runtime bridge: it turns a durable approval record plus its
 * collected votes into that verifier's input, and reads the record's own
 * quorum/ttl fields so the policy is stored with the request instead of being
 * re-supplied by every caller.
 *
 * Fail-closed rules:
 *  - a record without the exact S2 action digest cannot verify tickets;
 *  - a record without a quorum config never verifies here;
 *  - a missing/duplicate/unparseable approver registration refuses;
 *  - the verifier is called with the record's TTL as the approval window, so
 *    a ticket outside the window does not count.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  validateApprovalConfig,
  verifyUnifiedApproval,
  type ApproverKeyRegistration,
  type UnifiedApprovalVerifyResult,
} from "../safety/approval-contract.js";
import {
  validateQuorumConfig,
  type ApprovalQuorumConfig,
  type QuorumVerifier,
} from "./model.js";

export interface S2QuorumVerifierOptions {
  /** Registered approver id -> Ed25519 public key ring. Must hold >= n keys. */
  trustedApprovers: ApproverKeyRegistration[];
  /** Approver id that requested the action; excluded from the ring. */
  requesterApproverId?: string;
  /** Fingerprint of the requesting agent's key; a ticket from it is self-approval. */
  agentKeyFingerprint?: string;
  /**
   * Optional nonce store shared across verifications. Omit for a fresh set per
   * call: within one approval, repeated tickets are already refused by the
   * verifier's own duplicate counting. Cross-approval replay detection needs a
   * caller-owned, durable set; LocalApprovalStore already rebuilds one from its
   * hash-chained decision log before every vote, so store callers do not need
   * to pass it. Do not seed this with nonces already counted on the record
   * being verified: every collected vote is re-verified on each call.
   */
  usedNonces?: Set<string>;
}

const refused = (
  reason: string,
  quorumMet = 0,
  quorumRequired = 0,
): UnifiedApprovalVerifyResult => ({
  approved: false,
  reason,
  quorumRequired,
  quorumMet,
  approvers: [],
  actionDigest: "",
});

/**
 * Build the runtime quorum verifier used by the approval store and the
 * durable waiter. One verifier can serve every record: m, n and the window are
 * read from each record, and only the approver ring is deployment-wide.
 */
export function createS2QuorumVerifier(opts: S2QuorumVerifierOptions): QuorumVerifier {
  return ({ record, votes, now }) => {
    const quorum = record.quorum ?? null;
    if (!quorum) {
      return refused("quorum_not_configured");
    }
    const invalidQuorum = validateQuorumConfig(quorum);
    if (invalidQuorum) {
      return refused(invalidQuorum);
    }
    const actionDigest = record.action.s2ActionHash ?? null;
    if (!actionDigest) {
      return refused("quorum_action_binding_missing");
    }
    const openedMs = Date.parse(record.createdAt);
    if (!Number.isFinite(openedMs)) {
      return refused("quorum_invalid_window");
    }
    const config = { m: quorum.m, n: quorum.n, ttlSeconds: record.ttlSeconds };
    const invalidConfig = validateApprovalConfig(config);
    if (invalidConfig) {
      return refused(invalidConfig);
    }
    return verifyUnifiedApproval({
      tool: record.action.tool,
      input: null,
      actionDigest,
      tickets: votes.map((vote) => vote.ticket ?? null),
      config,
      trustedApprovers: opts.trustedApprovers,
      ...(opts.requesterApproverId ? { requesterApproverId: opts.requesterApproverId } : {}),
      ...(opts.agentKeyFingerprint ? { agentKeyFingerprint: opts.agentKeyFingerprint } : {}),
      windowOpenedAt: new Date(openedMs),
      usedNonces: opts.usedNonces ?? new Set<string>(),
      now,
    });
  };
}

export type QuorumSpecParseResult =
  | { ok: true; quorum: ApprovalQuorumConfig }
  | { ok: false; error: string };

/**
 * Parse a quorum policy spec: `2-of-3`, `2/3` or `2:3`. `1-of-1` is accepted and
 * states the historic single-approver policy explicitly.
 */
export function parseQuorumSpec(raw: string): QuorumSpecParseResult {
  const match = /^\s*(\d+)\s*(?:-?of-|\/|:)\s*(\d+)\s*$/i.exec(raw ?? "");
  if (!match) {
    return { ok: false, error: `invalid quorum spec "${raw}": expected <m>-of-<n>, <m>/<n> or <m>:<n>` };
  }
  const quorum = { m: Number.parseInt(match[1]!, 10), n: Number.parseInt(match[2]!, 10) };
  const invalid = validateQuorumConfig(quorum);
  if (invalid) return { ok: false, error: invalid };
  return { ok: true, quorum };
}
