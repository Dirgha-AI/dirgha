/**
 * ApprovalWaiter — clean wait/signal boundary for callers that need to hold an
 * action until a human decides (UN4). This interface is intentionally
 * independent of the durable runner wait/signal primitive (DI1): a caller can
 * pass a polling adapter, an event-bus adapter, or a durable runner adapter
 * without changing the approval model or store.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ApprovalRecord, ApprovalStatus } from "./model.js";

export interface ApprovalReader {
  get(id: string): Promise<ApprovalRecord | null>;
}

export type ApprovalWaitOutcome = ApprovalStatus | "timeout" | "aborted";

export interface ApprovalWaitResult {
  approvalId: string;
  outcome: ApprovalWaitOutcome;
  record: ApprovalRecord | null;
  waitedMs: number;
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
