/**
 * Offline outbox for approval decisions.
 *
 * A decision made without connectivity is stored as *intent*, not execution:
 * the item keeps the idempotency key it was created with, so replay after a
 * reconnect can never double-decide. On replay the server's answer is
 * authoritative: 409 means somebody already decided (the item is dropped and
 * reported), 410 means the window closed, and a retryable failure backs off.
 *
 * The store is an interface; the app persists to IndexedDB, tests use the
 * in-memory store.
 */

import type { ApprovalDecision, DecideApiResult } from "./types.ts";

export type OutboxState = "queued" | "sending" | "acked" | "conflict" | "expired" | "failed";

export interface OutboxItem {
  id: string;
  approvalId: string;
  decision: ApprovalDecision;
  idempotencyKey: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  nextAttemptAt: number;
  state: OutboxState;
  lastError?: string;
}

export interface OutboxStore {
  list(): Promise<OutboxItem[]>;
  put(item: OutboxItem): Promise<void>;
  remove(id: string): Promise<void>;
}

export class MemoryOutboxStore implements OutboxStore {
  private readonly items = new Map<string, OutboxItem>();

  async list(): Promise<OutboxItem[]> {
    return [...this.items.values()].map((item) => ({ ...item })).sort((a, b) => a.createdAt - b.createdAt);
  }

  async put(item: OutboxItem): Promise<void> {
    this.items.set(item.id, { ...item });
  }

  async remove(id: string): Promise<void> {
    this.items.delete(id);
  }
}

export interface EnqueueInput {
  approvalId: string;
  decision: ApprovalDecision;
  idempotencyKey: string;
  expiresAt: number;
  now: number;
}

export interface DrainReport {
  sent: number;
  conflicts: number;
  expired: number;
  /** 2xx answers whose record was already withdrawn: terminal, never retried. */
  cancelled: number;
  failed: number;
  retried: number;
  skipped: number;
  remaining: number;
}

export interface ApprovalOutboxOptions {
  store: OutboxStore;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxAttempts?: number;
}

export class ApprovalOutbox {
  private readonly store: OutboxStore;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;
  private draining: Promise<DrainReport> | undefined;

  constructor(options: ApprovalOutboxOptions) {
    this.store = options.store;
    this.baseBackoffMs = options.baseBackoffMs ?? 5_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 5 * 60_000;
    this.maxAttempts = options.maxAttempts ?? 5;
  }

  async list(): Promise<OutboxItem[]> {
    return this.store.list();
  }

  /** The queued key for this decision, so a retry reuses it instead of minting one. */
  async find(approvalId: string, decision: ApprovalDecision): Promise<OutboxItem | undefined> {
    const items = await this.store.list();
    return items.find(
      (item) =>
        item.approvalId === approvalId &&
        item.decision === decision &&
        (item.state === "queued" || item.state === "sending"),
    );
  }

  async enqueue(input: EnqueueInput): Promise<OutboxItem> {
    const existing = await this.find(input.approvalId, input.decision);
    if (existing && existing.idempotencyKey === input.idempotencyKey) return existing;

    const item: OutboxItem = {
      id: `outbox_${input.idempotencyKey}`,
      approvalId: input.approvalId,
      decision: input.decision,
      idempotencyKey: input.idempotencyKey,
      createdAt: input.now,
      expiresAt: input.expiresAt,
      attempts: 0,
      nextAttemptAt: 0,
      state: "queued",
    };
    await this.store.put(item);
    return item;
  }

  /**
   * Replay queued decisions in creation order. A second drain while one is
   * running joins the first instead of sending twice.
   */
  drain(send: (item: OutboxItem) => Promise<DecideApiResult>, now: number): Promise<DrainReport> {
    if (this.draining) return this.draining;
    const running = this.runDrain(send, now).finally(() => {
      this.draining = undefined;
    });
    this.draining = running;
    return running;
  }

  private async runDrain(
    send: (item: OutboxItem) => Promise<DecideApiResult>,
    now: number,
  ): Promise<DrainReport> {
    const report: DrainReport = {
      sent: 0,
      conflicts: 0,
      expired: 0,
      cancelled: 0,
      failed: 0,
      retried: 0,
      skipped: 0,
      remaining: 0,
    };

    for (const item of await this.store.list()) {
      if (item.state !== "queued") {
        await this.store.remove(item.id);
        continue;
      }
      if (now >= item.expiresAt) {
        report.expired += 1;
        await this.store.remove(item.id);
        continue;
      }
      if (item.attempts >= this.maxAttempts) {
        report.failed += 1;
        await this.store.remove(item.id);
        continue;
      }
      if (now < item.nextAttemptAt) {
        report.skipped += 1;
        continue;
      }

      let result: DecideApiResult;
      try {
        result = await send(item);
      } catch {
        result = { kind: "offline" };
      }

      switch (result.kind) {
        case "ok":
          // A 2xx whose record is already withdrawn is terminal, not a send.
          if (result.approval.status === "cancelled") report.cancelled += 1;
          else report.sent += 1;
          await this.store.remove(item.id);
          break;
        case "conflict":
          report.conflicts += 1;
          await this.store.remove(item.id);
          break;
        case "expired":
          report.expired += 1;
          await this.store.remove(item.id);
          break;
        case "not_found":
          report.failed += 1;
          await this.store.remove(item.id);
          break;
        case "unauthorized":
          // Needs a fresh sign-in: keep the item and stop this pass.
          report.skipped += 1;
          report.remaining = (await this.store.list()).length;
          return report;
        case "offline":
        case "error": {
          const attempts = item.attempts + 1;
          if (attempts >= this.maxAttempts) {
            report.failed += 1;
            await this.store.remove(item.id);
            break;
          }
          const backoff = Math.min(this.baseBackoffMs * 2 ** (attempts - 1), this.maxBackoffMs);
          await this.store.put({
            ...item,
            attempts,
            nextAttemptAt: now + backoff,
            lastError: result.kind === "error" ? (result.message ?? `status_${result.status}`) : "offline",
          });
          report.retried += 1;
          break;
        }
      }
    }

    report.remaining = (await this.store.list()).length;
    return report;
  }
}
