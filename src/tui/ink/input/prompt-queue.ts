/**
 * Prompt queue: submissions made while a turn is streaming.
 *
 * Two kinds exist:
 *   - "steer": redirect the active turn / apply before follow-ups.
 *   - "follow-up": run after the current turn finishes.
 *
 * Drain order is deterministic: all steer prompts in FIFO order, then all
 * follow-up prompts in FIFO order. Items can be recalled for editing or
 * removed individually. Pure array helpers back a small stateful class.
 */

export type PromptQueueKind = "steer" | "follow-up";

export interface QueuedPrompt {
  id: string;
  text: string;
  kind: PromptQueueKind;
  createdAt: number;
}

let idCounter = 0;

function makeId(now: number): string {
  idCounter += 1;
  return `${now.toString(36)}-${idCounter.toString(36)}`;
}

export interface EnqueueResult {
  queue: QueuedPrompt[];
  item: QueuedPrompt | null;
}

export function enqueuePrompt(
  queue: readonly QueuedPrompt[],
  text: string,
  kind: PromptQueueKind = "follow-up",
  now: number = Date.now(),
): EnqueueResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { queue: [...queue], item: null };
  }
  const item: QueuedPrompt = {
    id: makeId(now),
    text: trimmed,
    kind,
    createdAt: now,
  };
  return { queue: [...queue, item], item };
}

export interface RecallResult {
  queue: QueuedPrompt[];
  item: QueuedPrompt | null;
}

export function recallLastPrompt(
  queue: readonly QueuedPrompt[],
): RecallResult {
  if (queue.length === 0) return { queue: [], item: null };
  const item = queue[queue.length - 1] as QueuedPrompt;
  return { queue: queue.slice(0, -1), item };
}

export function recallPromptAt(
  queue: readonly QueuedPrompt[],
  index: number,
): RecallResult {
  if (index < 0 || index >= queue.length) {
    return { queue: [...queue], item: null };
  }
  const item = queue[index] as QueuedPrompt;
  return {
    queue: [...queue.slice(0, index), ...queue.slice(index + 1)],
    item,
  };
}

export function removePromptAt(
  queue: readonly QueuedPrompt[],
  index: number,
): RecallResult {
  return recallPromptAt(queue, index);
}

export function removeLastPrompt(
  queue: readonly QueuedPrompt[],
): RecallResult {
  return recallLastPrompt(queue);
}

export function editPromptAt(
  queue: readonly QueuedPrompt[],
  index: number,
  text: string,
): QueuedPrompt[] {
  if (index < 0 || index >= queue.length) return [...queue];
  const trimmed = text.trim();
  if (trimmed.length === 0) return [...queue];
  return queue.map((item, i) =>
    i === index ? { ...item, text: trimmed } : item,
  );
}

export interface DrainResult {
  steer: QueuedPrompt[];
  followUp: QueuedPrompt[];
  ordered: QueuedPrompt[];
}

/** Split a queue into execution order without mutating the input. */
export function drainPromptQueue(
  queue: readonly QueuedPrompt[],
): DrainResult {
  const steer = queue.filter((q) => q.kind === "steer");
  const followUp = queue.filter((q) => q.kind === "follow-up");
  return { steer, followUp, ordered: [...steer, ...followUp] };
}

export class PromptQueue {
  private items: QueuedPrompt[] = [];

  enqueue(
    text: string,
    kind: PromptQueueKind = "follow-up",
    now: number = Date.now(),
  ): QueuedPrompt | null {
    const res = enqueuePrompt(this.items, text, kind, now);
    this.items = res.queue;
    return res.item;
  }

  enqueueSteer(text: string, now: number = Date.now()): QueuedPrompt | null {
    return this.enqueue(text, "steer", now);
  }

  enqueueFollowUp(
    text: string,
    now: number = Date.now(),
  ): QueuedPrompt | null {
    return this.enqueue(text, "follow-up", now);
  }

  list(): QueuedPrompt[] {
    return [...this.items];
  }

  get size(): number {
    return this.items.length;
  }

  peek(): QueuedPrompt | undefined {
    return this.items[0];
  }

  recallLast(): QueuedPrompt | null {
    const res = recallLastPrompt(this.items);
    this.items = res.queue;
    return res.item;
  }

  recallAt(index: number): QueuedPrompt | null {
    const res = recallPromptAt(this.items, index);
    this.items = res.queue;
    return res.item;
  }

  removeAt(index: number): QueuedPrompt | null {
    const res = removePromptAt(this.items, index);
    this.items = res.queue;
    return res.item;
  }

  editAt(index: number, text: string): boolean {
    const before = this.items[index];
    const next = editPromptAt(this.items, index, text);
    this.items = next;
    return before !== undefined && before.text !== this.items[index]?.text;
  }

  /** Remove and return the next prompt in execution order (steer first). */
  dequeue(): QueuedPrompt | null {
    if (this.items.length === 0) return null;
    let index = this.items.findIndex((q) => q.kind === "steer");
    if (index === -1) index = 0;
    return this.removeAt(index);
  }

  drain(): DrainResult {
    const result = drainPromptQueue(this.items);
    this.items = [];
    return result;
  }

  clear(): void {
    this.items = [];
  }
}
