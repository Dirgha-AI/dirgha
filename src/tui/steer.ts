/**
 * Steer delivery.
 *
 * A "steer" is a queued prompt that must reach the agent *inside* the turn
 * that is already running, at the next step boundary (the start of the next
 * ReAct iteration), instead of waiting for the turn to finish. The agent
 * loop exposes that boundary as `AgentHooks.beforeTurn`, which receives the
 * live history array; injecting a user message there is a mid-turn course
 * correction without an abort/restart.
 *
 * Delivery goes through `SteerTransport` so tests can record injections
 * without an agent loop, and the TUI can inject into the running history.
 */

import type { Message } from "../kernel/types.js";
import type { QueuedPrompt } from "./prompt-queue.js";

export interface SteerMessage {
  id: string;
  text: string;
}

export interface SteerTransport {
  deliver(message: SteerMessage): void | Promise<void>;
}

/** Prefix that marks an injected message as mid-turn direction. */
export const STEER_MARKER = "[steer]";

/**
 * Transport that appends the steer as a user message to the running
 * turn's history. The next provider call in the same turn sees it.
 */
export function createHistorySteerTransport(
  history: Message[],
): SteerTransport {
  return {
    deliver(message: SteerMessage): void {
      history.push({
        role: "user",
        content: `${STEER_MARKER} ${message.text}`,
      });
    },
  };
}

/** Transport that records deliveries (tests, dry runs, audit surfaces). */
export function createRecordingSteerTransport(): SteerTransport & {
  readonly delivered: SteerMessage[];
} {
  const delivered: SteerMessage[] = [];
  return {
    delivered,
    deliver(message: SteerMessage): void {
      delivered.push({ ...message });
    },
  };
}

/**
 * Idempotent step-boundary injector. The queue is owned by the caller; the
 * relay only remembers which ids it already delivered so a boundary that
 * fires twice (or a queue snapshot that is read twice) cannot duplicate a
 * steer into the history.
 */
export class SteerRelay {
  private readonly delivered = new Set<string>();

  constructor(private readonly transport: SteerTransport) {}

  /** Inject every not-yet-delivered message, in order. Returns the batch. */
  async injectAtStepBoundary(
    pending: readonly SteerMessage[],
  ): Promise<SteerMessage[]> {
    const batch = pending.filter((m) => !this.delivered.has(m.id));
    for (const message of batch) {
      await this.transport.deliver(message);
      this.delivered.add(message.id);
    }
    return batch;
  }

  hasDelivered(id: string): boolean {
    return this.delivered.has(id);
  }
}

export function toSteerMessage(item: QueuedPrompt): SteerMessage {
  return { id: item.id, text: item.text };
}

/**
 * One boundary tick: deliver steer-mode items from `queue` and return the
 * queue with exactly the delivered items removed. Non-steer items keep
 * their order; nothing is delivered when no steer is pending.
 */
export async function injectSteers(
  queue: readonly QueuedPrompt[],
  relay: SteerRelay,
): Promise<{ injected: SteerMessage[]; remaining: QueuedPrompt[] }> {
  const steers = queue.filter((q) => q.mode === "steer");
  if (steers.length === 0) return { injected: [], remaining: [...queue] };
  const injected = await relay.injectAtStepBoundary(steers.map(toSteerMessage));
  return {
    injected,
    // Drop every steer the relay has delivered, not just this batch's: a
    // steer delivered on an earlier tick must never linger and be re-sent
    // later as an ordinary prompt.
    remaining: queue.filter(
      (q) => q.mode !== "steer" || !relay.hasDelivered(q.id),
    ),
  };
}

/**
 * Build the `AgentHooks.beforeTurn` callback that injects steers at each
 * step boundary. The queue lives with the caller (React state in the TUI);
 * this hook only reads it, delivers pending steers through a transport built
 * from the live history array, and writes back the queue minus what was
 * delivered. The relay is created once so a boundary cannot double-deliver.
 */
export function createSteerBoundaryHook(opts: {
  readQueue: () => readonly QueuedPrompt[];
  writeQueue: (queue: QueuedPrompt[]) => void;
  createTransport: (history: Message[]) => SteerTransport;
}): (turnIndex: number, history: Message[]) => Promise<"continue" | "abort"> {
  let relay: SteerRelay | null = null;
  return async (_turnIndex, history) => {
    relay ??= new SteerRelay(opts.createTransport(history));
    const queue = opts.readQueue();
    if (!queue.some((q) => q.mode === "steer")) return "continue";
    const { remaining } = await injectSteers(queue, relay);
    if (remaining.length !== queue.length) opts.writeQueue(remaining);
    return "continue";
  };
}
