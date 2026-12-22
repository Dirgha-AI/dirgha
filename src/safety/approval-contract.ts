/**
 * Unified approval contract (gap G8, threat T4).
 *
 * One contract for "may this exact action proceed, and who approved it":
 *  - exact action-digest binding (via the existing S2 ticket `actionHash`:
 *    SHA-256 over RFC-8785 JCS of `{tool, input}`), so an approval minted for
 *    one payload cannot be replayed against a different one;
 *  - m-of-n quorum: `m` *distinct* registered approvers (distinct approver id
 *    AND distinct Ed25519 key) must each present a valid ticket;
 *  - an expiry window: every ticket must be inside the configured TTL, and
 *    an optional window opened at `windowOpenedAt` closes at
 *    `windowOpenedAt + ttlSeconds` — silence after the close is refusal,
 *    never allowance (Ahimsa Rule 14 semantics, Lokahi `non_response`).
 *
 * The historic 45s single-approver path is preserved as configuration, not
 * as a separate code path: `{ m: 1, n: 1, ttlSeconds: 45 }`
 * (`APPROVAL_CONFIG_SINGLE_45S`). The quorum preset mirrors the Lokahi
 * Python consent defaults found at `tools/lokahi_consent.py`
 * (`Threshold(m=2, n=3)`) and `tools/mcp_stdio_proxy.py`
 * (`DEFAULT_APPROVAL_WINDOW_SECONDS = 900`): `{ m: 2, n: 3, ttlSeconds: 900 }`
 * (`APPROVAL_CONFIG_QUORUM_900S`).
 *
 * Cross-repo note (semantics align, digest bytes do not): Lokahi Python
 * computes its action digest over manifest + action + round nonce
 * (`compute_action_digest` in `tools/lokahi.py`) and counts signatures in
 * `ConsentFramework.check_consent`. Dirgha's S2 digest is over
 * `{tool, input}` only. The two digests are NOT interchangeable and tickets
 * must not be presented across repos; the shared contract is the semantics
 * (digest-bound, distinct approvers, expiry = refusal), implemented here on
 * the Dirgha side without rewriting Lokahi internals.
 *
 * All verification is fail-closed. A ticket that is expired, malformed,
 * digest-mismatched, self-approved, unregistered, or a replay simply does
 * not count toward quorum; if distinct valid approvers < m the result is a
 * refusal with a reason naming the binding constraint that failed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey } from "node:crypto";
import {
  computeActionHash,
  createS2ApprovalToken,
  verifyS2ApprovalToken,
  type S2ApprovalTicket,
} from "./lokahi-conformance.js";
import { sha256Hex } from "./lokahi-crypto.js";

/** Clock skew tolerated for future-dated tickets (matches the S2 verifier). */
export const APPROVAL_CLOCK_SKEW_MS = 5_000;

/**
 * Hard cap on a configured TTL. The S2 issuer refuses TTLs above 3600s
 * (`createS2ApprovalToken` clamps), so a larger configured window could
 * never be satisfied by a legitimately minted ticket; refusing it in the
 * config is fail-closed honesty rather than a silent clamp at verify time.
 */
export const APPROVAL_MAX_TTL_SECONDS = 3600;

export interface UnifiedApprovalConfig {
  /** Distinct valid approvers required. */
  m: number;
  /** Size of the approver set the threshold is defined over (registry must hold >= n). */
  n: number;
  /** Approval window / maximum ticket age, seconds. */
  ttlSeconds: number;
}

/** Historic behaviour, as configuration: one approver, 45s (Ahimsa Rule 14). */
export const APPROVAL_CONFIG_SINGLE_45S: UnifiedApprovalConfig = {
  m: 1,
  n: 1,
  ttlSeconds: 45,
};

/** Quorum behaviour mirroring the Lokahi Python consent/gateway defaults. */
export const APPROVAL_CONFIG_QUORUM_900S: UnifiedApprovalConfig = {
  m: 2,
  n: 3,
  ttlSeconds: 900,
};

export interface ApproverKeyRegistration {
  approverId: string;
  publicKeyPem: string;
}

export interface UnifiedApprovalVerifyInput {
  tool: string;
  input: unknown;
  /**
   * Exact S2 action digest recorded when the approval was requested
   * (`computeActionHash(tool, input)`). Durable approval records keep the
   * digest, not the payload; when supplied it is the binding every ticket is
   * compared against instead of recomputing from `tool` + `input`.
   */
  actionDigest?: string;
  tickets: Array<S2ApprovalTicket | null | undefined>;
  config: UnifiedApprovalConfig;
  trustedApprovers: ApproverKeyRegistration[];
  /** Approver id that requested the action; excluded from the ring (conflict of interest). */
  requesterApproverId?: string;
  /** Fingerprint of the requesting agent's own key; a ticket from it is self-approval. */
  agentKeyFingerprint?: string;
  /** When the approval window opened; closes at +ttlSeconds. Retrying does not reopen it. */
  windowOpenedAt?: Date;
  /** Replay store shared with the S2 verifier; valid nonces are consumed on success. */
  usedNonces?: Set<string>;
  now?: Date;
}

export interface UnifiedApprovalVerifyResult {
  approved: boolean;
  reason: string;
  quorumRequired: number;
  quorumMet: number;
  /** Distinct approvers whose tickets counted, sorted. */
  approvers: string[];
  /** The exact action digest every counted ticket was bound to. */
  actionDigest: string;
}

/** Returns a refusal reason, or null when the config is usable. */
export function validateApprovalConfig(config: UnifiedApprovalConfig): string | null {
  if (!Number.isInteger(config.m) || config.m < 1) {
    return "invalid_config:m_must_be_integer>=1";
  }
  if (!Number.isInteger(config.n) || config.n < config.m) {
    return "invalid_config:n_must_be_integer>=m";
  }
  if (
    !Number.isInteger(config.ttlSeconds) ||
    config.ttlSeconds < 1 ||
    config.ttlSeconds > APPROVAL_MAX_TTL_SECONDS
  ) {
    return `invalid_config:ttlSeconds_must_be_1..${APPROVAL_MAX_TTL_SECONDS}`;
  }
  return null;
}

function fingerprintOfPem(publicKeyPem: string): string | null {
  try {
    const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
    return sha256Hex(der);
  } catch {
    return null;
  }
}

/**
 * Mint one approver's ticket under a unified config. The ticket TTL is the
 * config window, so a ticket minted for the 45s preset can never satisfy a
 * 900s quorum window check on age alone beyond its own expiry, and a 900s
 * ticket presented under the 45s config is refused as outside that window.
 */
export function createUnifiedApprovalTicket(opts: {
  tool: string;
  input: unknown;
  approverId: string;
  approverPrivateKeyPem: string;
  config: UnifiedApprovalConfig;
  now?: Date;
}): S2ApprovalTicket {
  const invalid = validateApprovalConfig(opts.config);
  if (invalid) throw new Error(invalid);
  return createS2ApprovalToken({
    tool: opts.tool,
    input: opts.input,
    approverId: opts.approverId,
    approverPrivateKeyPem: opts.approverPrivateKeyPem,
    ttlSeconds: opts.config.ttlSeconds,
    now: opts.now,
  });
}

/**
 * Verify a set of S2 tickets against the unified contract.
 *
 * Counting rules (each mirrors a Lokahi Python consent rule):
 *  - ticket must be bound to the exact action digest of `{tool, input}`;
 *  - ticket's approver must be registered (id -> key binding is enforced by
 *    verifying against only that approver's registered key), not the
 *    requester, and not the agent's own key;
 *  - one approver counts once, and one key counts once even if registered
 *    under two ids;
 *  - ticket must be unexpired, not future-dated beyond skew, and its whole
 *    lifetime `[issuedAt, expiresAt]` must fit inside the configured TTL;
 *  - if a window opening is supplied, `now` must be before its close and
 *    tickets issued before the window opened (beyond skew) do not count.
 *
 * Refusal `reason` names the first binding constraint that explains why
 * quorum was not met: digest mismatch when no presented ticket binds to
 * this action, expiry/window reasons when timing is the blocker, otherwise
 * `insufficient_quorum:<met>/<required>`.
 */
export function verifyUnifiedApproval(input: UnifiedApprovalVerifyInput): UnifiedApprovalVerifyResult {
  const now = input.now ?? new Date();
  const actionDigest =
    typeof input.actionDigest === "string" && input.actionDigest.length > 0
      ? input.actionDigest
      : computeActionHash(input.tool, input.input);
  const base = {
    quorumRequired: Number.isInteger(input.config?.m) ? input.config.m : 0,
    quorumMet: 0,
    approvers: [] as string[],
    actionDigest,
  } satisfies Omit<UnifiedApprovalVerifyResult, "approved" | "reason">;

  const invalidConfig = validateApprovalConfig(input.config);
  if (invalidConfig) return { approved: false, reason: invalidConfig, ...base };

  const registry = new Map<string, ApproverKeyRegistration>();
  const keyFingerprints = new Map<string, string>();
  for (const reg of input.trustedApprovers ?? []) {
    if (!reg?.approverId || !reg.publicKeyPem) continue;
    if (registry.has(reg.approverId)) {
      return { approved: false, reason: "invalid_config:duplicate_approver_registration", ...base };
    }
    const fp = fingerprintOfPem(reg.publicKeyPem);
    if (!fp) {
      return { approved: false, reason: "invalid_config:unparseable_approver_key", ...base };
    }
    registry.set(reg.approverId, reg);
    keyFingerprints.set(reg.approverId, fp);
  }
  if (registry.size === 0) {
    return { approved: false, reason: "no_trusted_approvers_configured", ...base };
  }
  if (registry.size < input.config.n) {
    return {
      approved: false,
      reason: `insufficient_trusted_approvers_registered:${registry.size}/${input.config.n}`,
      ...base,
    };
  }

  const ttlMs = input.config.ttlSeconds * 1000;
  const windowOpenedMs = input.windowOpenedAt?.getTime();
  const windowClosesMs =
    windowOpenedMs !== undefined && Number.isFinite(windowOpenedMs)
      ? windowOpenedMs + ttlMs
      : undefined;
  if (windowClosesMs !== undefined && now.getTime() >= windowClosesMs) {
    return { approved: false, reason: "approval_window_closed_non_response", ...base };
  }

  const tickets = (input.tickets ?? []).filter(
    (t): t is S2ApprovalTicket => t !== null && t !== undefined,
  );
  if (tickets.length === 0) {
    return { approved: false, reason: "approval_missing", ...base };
  }

  const countedIds = new Set<string>();
  const countedFingerprints = new Set<string>();
  const countedNonces = new Set<string>();
  let sawDigestMatch = false;
  let sawExpired = false;
  let sawOutsideWindow = false;
  let firstRefusalReason: string | undefined;

  for (const ticket of tickets) {
    const refuse = (reason: string) => {
      if (!firstRefusalReason) firstRefusalReason = reason;
    };

    if (!ticket || ticket.ticketVersion !== "lokahi.s2.v1") {
      refuse("approval_malformed");
      continue;
    }
    if (ticket.tool !== input.tool || ticket.actionHash !== actionDigest) {
      refuse("approval_digest_mismatch");
      continue;
    }
    sawDigestMatch = true;

    const issuedMs = Date.parse(ticket.issuedAt);
    const expiresMs = Date.parse(ticket.expiresAt);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
      refuse("approval_malformed");
      continue;
    }
    if (expiresMs <= now.getTime() || now.getTime() - issuedMs > ttlMs + APPROVAL_CLOCK_SKEW_MS) {
      sawExpired = true;
      refuse("approval_expired");
      continue;
    }
    if (expiresMs - issuedMs > ttlMs) {
      sawOutsideWindow = true;
      refuse("approval_outside_configured_window");
      continue;
    }
    if (
      windowOpenedMs !== undefined &&
      Number.isFinite(windowOpenedMs) &&
      issuedMs < windowOpenedMs - APPROVAL_CLOCK_SKEW_MS
    ) {
      sawOutsideWindow = true;
      refuse("approval_issued_before_window");
      continue;
    }

    if (input.requesterApproverId && ticket.approverId === input.requesterApproverId) {
      refuse("approval_requester_excluded");
      continue;
    }
    const reg = registry.get(ticket.approverId);
    if (!reg) {
      refuse("approval_unregistered_approver");
      continue;
    }
    const fp = keyFingerprints.get(ticket.approverId)!;
    if (countedIds.has(ticket.approverId) || countedFingerprints.has(fp)) {
      refuse("approval_duplicate_approver");
      continue;
    }
    if (countedNonces.has(ticket.nonce)) {
      refuse("s2_approval_replay_detected");
      continue;
    }
    if (input.usedNonces?.has(ticket.nonce)) {
      refuse("s2_approval_replay_detected");
      continue;
    }

    // Verify against only this approver's registered key: the id -> key
    // binding cannot be swapped for another registered approver's key.
    const res = verifyS2ApprovalToken(ticket, {
      tool: input.tool,
      input: input.input,
      actionHash: actionDigest,
      trustedApproverPublicKeysPem: [reg.publicKeyPem],
      agentKeyFingerprint: input.agentKeyFingerprint,
      usedNonces: input.usedNonces,
      now,
    });
    if (!res.approved) {
      if (res.reason === "s2_approval_expired_silence_refusal") sawExpired = true;
      if (res.reason === "s2_action_hash_mismatch") sawDigestMatch = false;
      refuse(res.reason ?? "approval_invalid");
      continue;
    }

    countedIds.add(ticket.approverId);
    countedFingerprints.add(fp);
    countedNonces.add(ticket.nonce);
  }

  const approvers = [...countedIds].sort();
  const result: UnifiedApprovalVerifyResult = {
    approved: approvers.length >= input.config.m,
    reason: "",
    quorumRequired: input.config.m,
    quorumMet: approvers.length,
    approvers,
    actionDigest,
  };

  if (result.approved) {
    result.reason = "quorum_met";
    return result;
  }
  if (!sawDigestMatch && firstRefusalReason === "approval_digest_mismatch") {
    result.reason = "approval_digest_mismatch";
  } else if (sawExpired && approvers.length === 0) {
    result.reason = "approval_expired";
  } else if (sawOutsideWindow && approvers.length === 0) {
    result.reason = "approval_outside_configured_window";
  } else if (firstRefusalReason && approvers.length === 0 && firstRefusalReason !== "approval_digest_mismatch") {
    // A single presented ticket that failed for one named reason (replay,
    // self-approval, requester exclusion, bad signature, ...) is reported
    // by that reason rather than flattened into a count.
    result.reason = firstRefusalReason;
  } else if (approvers.length === 0) {
    result.reason = firstRefusalReason ?? "approval_missing";
  } else {
    result.reason = `insufficient_quorum:${approvers.length}/${input.config.m}`;
  }
  return result;
}
