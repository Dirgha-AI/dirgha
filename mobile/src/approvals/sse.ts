/**
 * SSE acknowledgement tracking for a decided approval.
 *
 * The control plane emits `approval.decided` / `approval.expired` events on
 * its workspace stream (frame: `event: dirgha`, `data: <json>`, `id: <id>`).
 * Frames can split across chunks, repeat after a reconnect, and arrive before
 * the decide HTTP response is processed, so the parser buffers partial frames
 * and the tracker de-duplicates by event id and remembers an ack that landed
 * early.
 */

import type { ApprovalStatus } from "./types.ts";

export interface ApprovalStreamEvent {
  id: string;
  type: string;
  approvalId?: string;
  status?: ApprovalStatus;
  receivedAt: number;
}

const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  "pending",
  "approved",
  "refused",
  "expired",
  "cancelled",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asStatus(value: unknown): ApprovalStatus | undefined {
  return APPROVAL_STATUSES.includes(value as ApprovalStatus) ? (value as ApprovalStatus) : undefined;
}

export class SseFrameParser {
  private buffer = "";

  push(chunk: string, receivedAt: number = Date.now()): ApprovalStreamEvent[] {
    // Normalise CRLF after appending, so a \r\n split across two chunks is
    // still treated as one line ending.
    this.buffer = (this.buffer + chunk).replace(/\r\n/g, "\n");
    const events: ApprovalStreamEvent[] = [];
    let boundary = this.buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const event = parseFrame(frame, receivedAt);
      if (event) events.push(event);
      boundary = this.buffer.indexOf("\n\n");
    }
    return events;
  }

  reset(): void {
    this.buffer = "";
  }
}

function parseFrame(frame: string, receivedAt: number): ApprovalStreamEvent | undefined {
  let eventName: string | undefined;
  let idField: string | undefined;
  const dataLines: string[] = [];

  for (const rawLine of frame.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "id") idField = value;
    else if (field === "data") dataLines.push(value);
  }

  if (dataLines.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join("\n"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const inner = isRecord(parsed.payload) ? parsed.payload : parsed;
  const type = asString(parsed.type) ?? eventName ?? "message";
  const approvalId = asString(inner.id) ?? asString(inner.approvalId) ?? asString(parsed.approvalId);
  const status = asStatus(inner.status) ?? asStatus(parsed.status);
  const id = idField ?? asString(parsed.id) ?? `${type}:${approvalId ?? "none"}:${status ?? "none"}`;

  const event: ApprovalStreamEvent = { id, type, receivedAt };
  if (approvalId !== undefined) event.approvalId = approvalId;
  if (status !== undefined) event.status = status;
  return event;
}

export type AckOutcome =
  | { kind: "acked"; approvalId: string; status: ApprovalStatus; eventId: string }
  | { kind: "expired"; approvalId: string; eventId: string }
  | { kind: "timeout" };

/** What the round-trip needs from the stream: wait for this approval's ack. */
export interface AckWaiter {
  wait(approvalId: string, options?: { timeoutMs?: number }): Promise<AckOutcome>;
}

/** Injectable timeout so tests are deterministic (no wall-clock sleeps). */
export type AckTimer = (callback: () => void, ms: number) => () => void;

export const defaultAckTimer: AckTimer = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

export class ApprovalAckTracker implements AckWaiter {
  private readonly timer: AckTimer;
  private readonly waiters = new Map<string, Set<(outcome: AckOutcome) => void>>();
  private readonly outcomes = new Map<string, AckOutcome>();
  private readonly seen = new Set<string>();

  constructor(options: { timer?: AckTimer } = {}) {
    this.timer = options.timer ?? defaultAckTimer;
  }

  /** Feed one parsed event. Returns the ack it produced, if any. */
  handle(event: ApprovalStreamEvent): AckOutcome | undefined {
    if (this.seen.has(event.id)) return undefined;
    this.seen.add(event.id);

    if (event.approvalId === undefined || event.status === undefined || event.status === "pending") {
      return undefined;
    }

    const outcome: AckOutcome =
      event.status === "expired"
        ? { kind: "expired", approvalId: event.approvalId, eventId: event.id }
        : { kind: "acked", approvalId: event.approvalId, status: event.status, eventId: event.id };

    this.outcomes.set(event.approvalId, outcome);
    const waiters = this.waiters.get(event.approvalId);
    if (waiters) {
      for (const settle of [...waiters]) settle(outcome);
    }
    return outcome;
  }

  /** Parse a raw SSE chunk, then handle every complete event it contains. */
  handleChunk(chunk: string, receivedAt: number = Date.now(), parser?: SseFrameParser): AckOutcome[] {
    const feed = parser ?? new SseFrameParser();
    const outcomes: AckOutcome[] = [];
    for (const event of feed.push(chunk, receivedAt)) {
      const outcome = this.handle(event);
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  outcomeFor(approvalId: string): AckOutcome | undefined {
    return this.outcomes.get(approvalId);
  }

  hasSeen(eventId: string): boolean {
    return this.seen.has(eventId);
  }

  forget(approvalId: string): void {
    this.outcomes.delete(approvalId);
  }

  wait(approvalId: string, options: { timeoutMs?: number } = {}): Promise<AckOutcome> {
    const existing = this.outcomes.get(approvalId);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve) => {
      let cancel: () => void = () => {};
      let settled = false;
      const settle = (outcome: AckOutcome): void => {
        if (settled) return;
        settled = true;
        cancel();
        const set = this.waiters.get(approvalId);
        set?.delete(settle);
        if (set && set.size === 0) this.waiters.delete(approvalId);
        resolve(outcome);
      };

      const set = this.waiters.get(approvalId) ?? new Set<(outcome: AckOutcome) => void>();
      set.add(settle);
      this.waiters.set(approvalId, set);

      if (options.timeoutMs !== undefined) {
        cancel = this.timer(() => settle({ kind: "timeout" }), options.timeoutMs);
      }
    });
  }
}
