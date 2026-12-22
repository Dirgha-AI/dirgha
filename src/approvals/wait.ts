/**
 * ApprovalWaiter — clean wait/signal boundary for callers that need to hold an
 * action until a human decides (UN4). This interface is intentionally
 * independent of the durable runner wait/signal primitive (DI1): a caller can
 * pass a polling adapter, an event-bus adapter, or a durable runner adapter
 * without changing the approval model or store.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ApprovalQuorumState, ApprovalRecord, ApprovalStatus, QuorumVerifier } from "./model.js";
import { approvalQuorumState } from "./model.js";

export interface ApprovalReader {
  get(id: string): Promise<ApprovalRecord | null>;
}

/**
 * Terminal outcomes plus two honest non-outcomes:
 *  - "timeout": the deadline passed with the record still pending/unknown;
 *  - "unverified": a state was reached but could not be trusted (store read
 *    error, or an "approved" quorum record whose votes do not re-verify).
 * Callers must treat both as "no action" (ADR-0002: unknown is not pending).
 */
export type ApprovalWaitOutcome = ApprovalStatus | "timeout" | "aborted" | "unverified";

export interface ApprovalWaitResult {
  approvalId: string;
  outcome: ApprovalWaitOutcome;
  record: ApprovalRecord | null;
  waitedMs: number;
  /** Why the wait ended without a trusted terminal state. */
  reason?: string;
  /** Progress of an m-of-n quorum at the time the wait ended. */
  quorum?: ApprovalQuorumState | null;
}

export interface ApprovalWaitOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface ApprovalWaiter {
  wait(approvalId: string, opts?: ApprovalWaitOptions): Promise<ApprovalWaitResult>;
  /** Optional push hint for adapters backed by an event bus or durable runner. */
  notify?(approvalId: string): void;
}

const TERMINAL: ReadonlySet<string> = new Set(["approved", "denied", "expired", "cancelled"]);

function delay(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(1, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Polling waiter over any ApprovalReader (local store, HTTP adapter, ...).
 * Resolves when the record reaches a terminal state, or on timeout/abort.
 */
export function createPollingApprovalWaiter(
  reader: ApprovalReader,
  defaults: { timeoutMs?: number; pollIntervalMs?: number } = {},
): ApprovalWaiter {
  return {
    async wait(approvalId, opts = {}) {
      const started = Date.now();
      const timeoutMs = opts.timeoutMs ?? defaults.timeoutMs ?? 60_000;
      const pollIntervalMs = opts.pollIntervalMs ?? defaults.pollIntervalMs ?? 250;
      const deadline = started + Math.max(0, timeoutMs);
      let record: ApprovalRecord | null = null;
      while (true) {
        record = await reader.get(approvalId);
        if (record && TERMINAL.has(record.status)) {
          return { approvalId, outcome: record.status, record, waitedMs: Date.now() - started };
        }
        if (opts.signal?.aborted) {
          return { approvalId, outcome: "aborted", record, waitedMs: Date.now() - started };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return { approvalId, outcome: "timeout", record, waitedMs: Date.now() - started };
        }
        const slept = await delay(Math.min(pollIntervalMs, remaining), opts.signal);
        if (!slept) {
          return {
            approvalId,
            outcome: opts.signal?.aborted ? "aborted" : "timeout",
            record: await reader.get(approvalId),
            waitedMs: Date.now() - started,
          };
        }
      }
    },
  };
}

export interface DurableApprovalWaiterOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Clock used for expiry checks and quorum re-verification; defaults to the wall clock. */
  now?: () => Date;
  /**
   * Re-verifies a persisted m-of-n approval before the waiter reports it as
   * approved (defense in depth: a tampered or half-written record must not be
   * acted on). Required to report "approved" for a quorum record.
   */
  verifyQuorum?: QuorumVerifier;
  /** Observes a store read failure; the wait still fails closed. */
  onStoreError?: (error: unknown) => void;
}

/**
 * Durable ApprovalWaiter over any ApprovalReader.
 *
 * State lives in the persisted record, not in this process: a restart simply
 * re-reads the same JSONL-backed store, so votes cast before a restart still
 * count. It never manufactures progress:
 *  - expiry is honoured even if the reader forgot to apply it;
 *  - a pending record (including a partial quorum) keeps waiting, then times
 *    out - it is never treated as approved;
 *  - an "approved" quorum record is only reported approved when the persisted
 *    votes re-verify; otherwise the outcome is "unverified";
 *  - a store read error ends the wait as "unverified", never as approved.
 */
export function createDurableApprovalWaiter(
  reader: ApprovalReader,
  defaults: DurableApprovalWaiterOptions = {},
): ApprovalWaiter {
  const clock = (): Date => defaults.now?.() ?? new Date();

  const verifyApproved = async (
    record: ApprovalRecord,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const quorum = record.quorum ?? null;
    if (!quorum) return { ok: true };
    const votes = record.votes ?? [];
    if (!defaults.verifyQuorum) {
      return { ok: false, reason: "quorum_verifier_not_configured" };
    }
    try {
      const result = await defaults.verifyQuorum({ record, votes, now: clock() });
      if (!result || result.approved !== true) {
        return { ok: false, reason: result?.reason || "quorum_not_verified" };
      }
      if (result.quorumMet !== votes.length) {
        return {
          ok: false,
          reason: `quorum_vote_not_counted: ${result.quorumMet}/${votes.length}`,
        };
      }
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        reason: `quorum_verification_error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  return {
    async wait(approvalId, opts = {}) {
      const started = Date.now();
      const timeoutMs = opts.timeoutMs ?? defaults.timeoutMs ?? 60_000;
      const pollIntervalMs = opts.pollIntervalMs ?? defaults.pollIntervalMs ?? 250;
      const deadline = started + Math.max(0, timeoutMs);
      let record: ApprovalRecord | null = null;
      while (true) {
        try {
          record = await reader.get(approvalId);
        } catch (error) {
          defaults.onStoreError?.(error);
          return {
            approvalId,
            outcome: "unverified",
            record: null,
            waitedMs: Date.now() - started,
            reason: `store_error: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        const quorum = record?.quorum ? approvalQuorumState(record.quorum, record.votes ?? []) : null;

        if (record) {
          // Honour expiry even when the reader did not apply it on read.
          if (record.status === "pending" && Date.parse(record.expiresAt) <= clock().getTime()) {
            return {
              approvalId,
              outcome: "expired",
              record: { ...record, status: "expired" },
              waitedMs: Date.now() - started,
              quorum,
            };
          }
          if (TERMINAL.has(record.status)) {
            if (record.status === "approved") {
              const verification = await verifyApproved(record);
              if (!verification.ok) {
                return {
                  approvalId,
                  outcome: "unverified",
                  record,
                  waitedMs: Date.now() - started,
                  reason: verification.reason,
                  quorum,
                };
              }
            }
            return {
              approvalId,
              outcome: record.status,
              record,
              waitedMs: Date.now() - started,
              quorum,
            };
          }
        }
        if (opts.signal?.aborted) {
          return {
            approvalId,
            outcome: "aborted",
            record,
            waitedMs: Date.now() - started,
            ...(quorum ? { quorum } : {}),
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            approvalId,
            outcome: "timeout",
            record,
            waitedMs: Date.now() - started,
            ...(quorum ? { quorum } : {}),
          };
        }
        const slept = await delay(Math.min(pollIntervalMs, remaining), opts.signal);
        if (!slept) {
          return {
            approvalId,
            outcome: opts.signal?.aborted ? "aborted" : "timeout",
            record: await reader.get(approvalId).catch(() => null),
            waitedMs: Date.now() - started,
          };
        }
      }
    },
  };
}
