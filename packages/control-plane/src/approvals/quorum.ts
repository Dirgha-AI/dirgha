/**
 * m-of-n approval quorum for the control-plane approval queue.
 *
 * Mirrors the TypeScript local-store contract (`src/approvals/model.ts`):
 * a record may carry `{ m, n }`, each approve is a persisted vote keyed by a
 * distinct approver identity, the record stays `pending` until `m` distinct
 * approvals exist, and any deny closes the record immediately (deny wins).
 * Records without a quorum keep the historic single-approver path exactly.
 *
 * Fail-closed rules, all enforced against SQLite rather than memory:
 *  - malformed quorum (`m` or `n` non-integer, `m < 1`, `n < m`) is refused;
 *  - a vote without an approver identity is refused;
 *  - a second vote by the same approver is refused (or replayed idempotently
 *    when the caller repeats the same idempotency key);
 *  - the insert and the count run inside one transaction, so concurrent votes
 *    cannot both be the one that reaches `m` without seeing each other.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ApprovalVoteRow } from "../types.ts";

export interface ApprovalQuorumConfig {
  /** Distinct approvers required before the approval is granted. */
  m: number;
  /** Size of the approver set the threshold is defined over. */
  n: number;
}

/** How far a pending quorum has come. Derived from persisted votes only. */
export interface QuorumState {
  m: number;
  n: number;
  met: number;
  approvers: string[];
  satisfied: boolean;
}

export function validateQuorumConfig(config: ApprovalQuorumConfig | null | undefined): string | null {
  if (config === null || config === undefined) return null;
  if (!Number.isInteger(config.m) || config.m < 1) {
    return "invalid_quorum:m_must_be_integer>=1";
  }
  if (!Number.isInteger(config.n) || config.n < config.m) {
    return "invalid_quorum:n_must_be_integer>=m";
  }
  return null;
}

export type QuorumParseResult =
  | { ok: true; quorum: ApprovalQuorumConfig | null }
  | { ok: false; error: string };

/**
 * Parse the wire forms a caller may send: `{ m, n }`, or the string spec
 * `2-of-3` / `2/3` / `2:3`. Absent (`undefined`) means "no quorum", which is the
 * historic single-approver path; `null` states the same explicitly.
 */
export function parseQuorumPayload(raw: unknown): QuorumParseResult {
  if (raw === undefined || raw === null) return { ok: true, quorum: null };
  if (typeof raw === "string") {
    const match = /^\s*(\d+)\s*(?:-?of-|\/|:)\s*(\d+)\s*$/i.exec(raw);
    if (!match) {
      return { ok: false, error: `invalid quorum spec "${raw}": expected <m>-of-<n>, <m>/<n> or <m>:<n>` };
    }
    const quorum = { m: Number.parseInt(match[1]!, 10), n: Number.parseInt(match[2]!, 10) };
    const invalid = validateQuorumConfig(quorum);
    if (invalid) return { ok: false, error: invalid };
    return { ok: true, quorum };
  }
  if (typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    // `{ m, n }` only: a partial or misnamed shape is malformed, never defaulted.
    if (typeof record.m !== "number" || typeof record.n !== "number") {
      return { ok: false, error: "invalid quorum: expected { m: number, n: number }" };
    }
    const quorum = { m: record.m, n: record.n };
    const invalid = validateQuorumConfig(quorum);
    if (invalid) return { ok: false, error: invalid };
    return { ok: true, quorum };
  }
  return { ok: false, error: "invalid quorum: expected { m, n } or an <m>-of-<n> string" };
}

/** Distinct approvers, oldest vote first; a repeated identity never counts twice. */
export function quorumStateOf(quorum: ApprovalQuorumConfig, votes: readonly ApprovalVoteRow[]): QuorumState {
  const approvers: string[] = [];
  const seen = new Set<string>();
  for (const vote of votes) {
    if (vote.decision !== "approve") continue;
    if (seen.has(vote.approverId)) continue;
    seen.add(vote.approverId);
    approvers.push(vote.approverId);
  }
  return { m: quorum.m, n: quorum.n, met: approvers.length, approvers, satisfied: approvers.length >= quorum.m };
}
