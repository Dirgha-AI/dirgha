/**
 * Durable run-scoped steering queue (W1-02 first slice).
 *
 * The in-memory `QueuedPrompt` list in `prompt-queue.ts` lives with the React
 * state of one process. This module adds the durable counterpart: a bounded
 * FIFO queue persisted per run, so a steer accepted while a turn is in flight
 * survives a restart and is delivered at most once.
 *
 * Delivery is claimed atomically before the transport is called: a claimed
 * item is recorded as `delivered` on disk, so a crash or a repeated boundary
 * tick can never inject the same steer twice. A corrupt file or a run-id
 * mismatch fails closed with an error instead of silently starting empty.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PromptMode } from "./prompt-queue.js";

export const STEER_QUEUE_SCHEMA = "dirgha.steer-queue.v1" as const;
export const STEER_QUEUE_DEFAULT_MAX = 32;

export type SteerQueueStatus = "queued" | "delivered" | "cancelled";

export interface SteerQueueItem {
  id: string;
  seq: number;
  text: string;
  mode: PromptMode;
  status: SteerQueueStatus;
  createdAt: string;
  deliveredAt?: string;
  cancelledAt?: string;
  idempotencyKey?: string;
}

export interface DurableSteerQueueState {
  schema: typeof STEER_QUEUE_SCHEMA;
  runId: string;
  seq: number;
  items: SteerQueueItem[];
}

export interface DurableSteerQueueOptions {
  filePath: string;
  runId: string;
  maxItems?: number;
  now?: () => string;
  idFactory?: () => string;
}

export class SteerQueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SteerQueueError";
  }
}

export class SteerQueueFullError extends SteerQueueError {
  constructor(limit: number) {
    super(`steer queue is full (${limit} queued items)`);
    this.name = "SteerQueueFullError";
  }
}

/** Default durable location for a run's steer queue. */
export function steerQueuePath(runId: string): string {
  const safe = runId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(homedir(), ".dirgha", "runs", safe, "steer-queue.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateState(value: unknown, runId: string): DurableSteerQueueState {
  if (!isRecord(value) || value.schema !== STEER_QUEUE_SCHEMA) {
    throw new SteerQueueError("steer queue file has an unsupported schema");
  }
  if (value.runId !== runId) {
    throw new SteerQueueError(
      `steer queue belongs to run ${String(value.runId)}, not ${runId}`,
    );
  }
  if (typeof value.seq !== "number" || !Number.isFinite(value.seq)) {
    throw new SteerQueueError("steer queue file has an invalid sequence counter");
  }
  if (!Array.isArray(value.items)) {
    throw new SteerQueueError("steer queue file has no items array");
  }
  for (const item of value.items) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.seq !== "number" ||
      typeof item.text !== "string" ||
      (item.mode !== "queue" && item.mode !== "steer") ||
      (item.status !== "queued" && item.status !== "delivered" && item.status !== "cancelled")
    ) {
      throw new SteerQueueError("steer queue file contains a malformed item");
    }
  }
  return value as unknown as DurableSteerQueueState;
}

export class DurableSteerQueue {
  private readonly filePath: string;
  private readonly runId: string;
  private readonly maxItems: number;
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private state: DurableSteerQueueState;

  constructor(options: DurableSteerQueueOptions) {
    if (!options.filePath) throw new SteerQueueError("filePath is required");
    if (!options.runId) throw new SteerQueueError("runId is required");
    this.filePath = options.filePath;
    this.runId = options.runId;
    this.maxItems = Math.max(1, options.maxItems ?? STEER_QUEUE_DEFAULT_MAX);
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => `st_${randomUUID().slice(0, 8)}`);
    this.state = this.load();
  }

  private load(): DurableSteerQueueState {
    if (!existsSync(this.filePath)) {
      return { schema: STEER_QUEUE_SCHEMA, runId: this.runId, seq: 0, items: [] };
    }
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      throw new SteerQueueError(
        `cannot read steer queue: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new SteerQueueError(
        `steer queue file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return validateState(parsed, this.runId);
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    renameSync(tmp, this.filePath);
  }

  private queued(): SteerQueueItem[] {
    return this.state.items.filter((item) => item.status === "queued");
  }

  /**
   * Append a prompt. Blank text is rejected; a repeated idempotency key
   * returns the existing item instead of adding a duplicate. The queue never
   * grows past maxItems — it refuses instead of dropping older items.
   */
  enqueue(
    text: string,
    options: { mode?: PromptMode; idempotencyKey?: string } = {},
  ): SteerQueueItem {
    const trimmed = text.trim();
    if (trimmed === "") throw new SteerQueueError("cannot enqueue empty text");
    const key = options.idempotencyKey;
    if (key !== undefined) {
      const existing = this.state.items.find((item) => item.idempotencyKey === key);
      if (existing) return { ...existing };
    }
    if (this.queued().length >= this.maxItems) {
      throw new SteerQueueFullError(this.maxItems);
    }
    const seq = this.state.seq + 1;
    const item: SteerQueueItem = {
      id: this.idFactory(),
      seq,
      text: trimmed,
      mode: options.mode === "queue" ? "queue" : "steer",
      status: "queued",
      createdAt: this.now(),
      ...(key !== undefined ? { idempotencyKey: key } : {}),
    };
    this.state = { ...this.state, seq, items: [...this.state.items, item] };
    this.persist();
    return { ...item };
  }

  list(options: { status?: SteerQueueStatus } = {}): SteerQueueItem[] {
    const items = options.status
      ? this.state.items.filter((item) => item.status === options.status)
      : this.state.items;
    return items.map((item) => ({ ...item }));
  }

  pending(): SteerQueueItem[] {
    return this.queued();
  }

  /**
   * Claim every queued steer-mode item for delivery at a step boundary.
   * Claimed items are marked `delivered` and persisted before returning, so
   * a second call (or a restart) returns an empty batch. Queue-mode items
   * stay queued for after the turn.
   */
  claimSteers(): SteerQueueItem[] {
    const at = this.now();
    const claimed: SteerQueueItem[] = [];
    const items = this.state.items.map((item) => {
      if (item.status === "queued" && item.mode === "steer") {
        const next: SteerQueueItem = { ...item, status: "delivered", deliveredAt: at };
        claimed.push(next);
        return next;
      }
      return item;
    });
    if (claimed.length > 0) {
      this.state = { ...this.state, items };
      this.persist();
    }
    return claimed.map((item) => ({ ...item }));
  }

  /** Cancel one queued item. Ids may be exact or a unique prefix. */
  cancel(idOrPrefix: string): SteerQueueItem {
    const matches = this.state.items.filter(
      (item) => item.id === idOrPrefix || item.id.startsWith(idOrPrefix),
    );
    if (matches.length === 0) throw new SteerQueueError(`unknown steer queue item: ${idOrPrefix}`);
    if (matches.length > 1) {
      throw new SteerQueueError(`ambiguous steer queue id prefix: ${idOrPrefix}`);
    }
    const target = matches[0]!;
    if (target.status !== "queued") {
      throw new SteerQueueError(`item ${target.id} is already ${target.status}`);
    }
    const updated: SteerQueueItem = { ...target, status: "cancelled", cancelledAt: this.now() };
    this.state = {
      ...this.state,
      items: this.state.items.map((item) => (item.id === target.id ? updated : item)),
    };
    this.persist();
    return { ...updated };
  }

  /** Snapshot of the durable state (for replay/audit output). */
  snapshot(): DurableSteerQueueState {
    return JSON.parse(JSON.stringify(this.state)) as DurableSteerQueueState;
  }
}
