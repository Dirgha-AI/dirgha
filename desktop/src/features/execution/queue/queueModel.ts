/**
 * Composer pending-message queue.
 *
 * While a Turn runs the composer accepts further messages instead of
 * dropping them or interleaving them into the running request. They wait in
 * this queue — the pending list above the composer — and either run in
 * submission order when the active Turn ends, or, when the runtime
 * advertises mid-Turn input (`turn/steer` in the `initialize` capabilities),
 * are injected into the running Turn at its next step boundary.
 *
 * Everything here is a pure function over an immutable array: the React
 * state lives in `useComposerQueue`, and tests exercise every transition
 * without rendering.
 */

/** Transient states describe an attempt in flight, never stored state. */
export type QueuedStatus = "queued" | "sending" | "steering" | "failed";

export interface QueuedMessage {
  /** Stable id for reorder/edit/remove and list keys. */
  id: string;
  /** Text as it will be delivered (attached files already inlined). */
  text: string;
  skillIds: string[];
  /**
   * Idempotency key reused for every retry of this exact content. Editing
   * the text regenerates it: the service rejects a reused id whose content
   * changed, and a retry must not deliver the message twice.
   */
  messageId: string;
  status: QueuedStatus;
  /** Why the last delivery attempt failed; null while healthy. */
  error: string | null;
  createdAt: string;
}

export const QUEUE_LIMIT = 20;
export const QUEUE_TEXT_LIMIT = 20_000;
export const QUEUE_SKILL_LIMIT = 8;

const STATUSES: readonly QueuedStatus[] = [
  "queued",
  "sending",
  "steering",
  "failed",
];

export function newQueueId(): string {
  return `q-${crypto.randomUUID()}`;
}

/** The idempotency key the service stores with the delivered message. */
export function newMessageId(): string {
  return `desktop-${crypto.randomUUID()}`;
}

function normalizeSkills(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim().length > 0,
      ),
    ),
  ].slice(0, QUEUE_SKILL_LIMIT);
}

export interface EnqueueInput {
  text: string;
  skillIds?: readonly string[];
  /** Test seam: real callers let the message id be generated. */
  messageId?: string;
  createdAt?: string;
}

/**
 * Append one message. Blank text and a full queue are refused (the caller
 * keeps the draft), so nothing is silently truncated or dropped.
 */
export function enqueueMessage(
  queue: readonly QueuedMessage[],
  input: EnqueueInput,
): QueuedMessage[] {
  const text = input.text.trim();
  if (!text || queue.length >= QUEUE_LIMIT) return [...queue];
  return [
    ...queue,
    {
      id: newQueueId(),
      text: text.slice(0, QUEUE_TEXT_LIMIT),
      skillIds: normalizeSkills(input.skillIds),
      messageId: input.messageId ?? newMessageId(),
      status: "queued",
      error: null,
      createdAt: input.createdAt ?? new Date().toISOString(),
    },
  ];
}

export function removeMessage(
  queue: readonly QueuedMessage[],
  id: string,
): QueuedMessage[] {
  return queue.filter((item) => item.id !== id);
}

/**
 * Replace a message's text. Empty text removes it, matching what the user
 * sees when they save an empty editor. The id survives; the idempotency key
 * does not, because the service treats a reused key with new content as a
 * conflict.
 */
export function editMessage(
  queue: readonly QueuedMessage[],
  id: string,
  text: string,
): QueuedMessage[] {
  const next = text.trim();
  if (!next) return removeMessage(queue, id);
  return queue.map((item) =>
    item.id === id
      ? {
          ...item,
          text: next.slice(0, QUEUE_TEXT_LIMIT),
          messageId: newMessageId(),
          status: "queued",
          error: null,
        }
      : item,
  );
}

/**
 * Move one message by `delta` slots (negative = earlier), clamped to the
 * ends. Every other message keeps its relative order.
 */
export function moveMessage(
  queue: readonly QueuedMessage[],
  id: string,
  delta: number,
): QueuedMessage[] {
  const from = queue.findIndex((item) => item.id === id);
  if (from === -1 || delta === 0) return [...queue];
  const to = Math.max(0, Math.min(queue.length - 1, from + delta));
  if (to === from) return [...queue];
  const next = [...queue];
  const [item] = next.splice(from, 1);
  if (!item) return [...queue];
  next.splice(to, 0, item);
  return next;
}

export function setStatus(
  queue: readonly QueuedMessage[],
  id: string,
  status: QueuedStatus,
  error: string | null = null,
): QueuedMessage[] {
  return queue.map((item) =>
    item.id === id ? { ...item, status, error } : item,
  );
}

/** The message the queue would run next — if it is ready to run. */
export function headMessage(
  queue: readonly QueuedMessage[],
): QueuedMessage | null {
  return queue[0] ?? null;
}

/** True when appending is possible; a full queue asks the user first. */
export function isQueueFull(queue: readonly QueuedMessage[]): boolean {
  return queue.length >= QUEUE_LIMIT;
}

export interface SteerAvailability {
  supported: boolean;
  /** i18n key + English default, so the UI explains the disabled state. */
  reasonKey: string | null;
  reason: string | null;
}

/**
 * Whether a queued message can be injected into the running Turn.
 *
 * Two independent conditions, both honest: the runtime must advertise
 * mid-Turn input, and a Turn must actually be running to receive it. When
 * either is missing the action is disabled and this explanation is shown,
 * instead of a button that fails after the click.
 */
export function steerAvailability(input: {
  advertised: boolean;
  running: boolean;
}): SteerAvailability {
  if (!input.advertised) {
    return {
      supported: false,
      reasonKey: "composer.queue.steerUnsupported",
      reason:
        "This runtime does not accept mid-Turn input, so queued messages run after the current Turn.",
    };
  }
  if (!input.running) {
    return {
      supported: false,
      reasonKey: "composer.queue.steerIdle",
      reason:
        "No Turn is running. Queued messages start a Turn of their own in order.",
    };
  }
  return { supported: true, reasonKey: null, reason: null };
}

/**
 * Does the app server advertise `turn/steer` in its `initialize` reply?
 *
 * Fail closed: a handshake without a method list (older service, local-only
 * server) cannot prove mid-Turn input exists, so steering is offered as
 * unavailable rather than attempted and failed.
 */
export function runtimeAdvertisesSteer(
  serverInfo: { capabilities?: { methods?: readonly string[] } } | null | undefined,
): boolean {
  const methods = serverInfo?.capabilities?.methods;
  return Array.isArray(methods) && methods.includes("turn/steer");
}

/**
 * Validate what came back from storage. Anything malformed is dropped rather
 * than repaired into a message the user never typed; transient states are
 * reset because an in-flight attempt did not survive the reload.
 */
export function sanitizeQueue(raw: unknown): QueuedMessage[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const queue: QueuedMessage[] = [];
  for (const entry of raw) {
    if (queue.length >= QUEUE_LIMIT) break;
    if (typeof entry !== "object" || entry === null) continue;
    const candidate = entry as Record<string, unknown>;
    const text =
      typeof candidate.text === "string" ? candidate.text.trim() : "";
    if (!text) continue;
    const id =
      typeof candidate.id === "string" && candidate.id
        ? candidate.id
        : newQueueId();
    if (seen.has(id)) continue;
    seen.add(id);
    const status = STATUSES.includes(candidate.status as QueuedStatus)
      ? (candidate.status as QueuedStatus)
      : "queued";
    queue.push({
      id,
      text: text.slice(0, QUEUE_TEXT_LIMIT),
      skillIds: normalizeSkills(candidate.skillIds),
      messageId:
        typeof candidate.messageId === "string" && candidate.messageId
          ? candidate.messageId
          : newMessageId(),
      // A failed attempt is retried explicitly; a sending/steering one is
      // re-armed as plain queued because its outcome is unknown.
      status: status === "failed" ? "failed" : "queued",
      error: null,
      createdAt:
        typeof candidate.createdAt === "string"
          ? candidate.createdAt
          : new Date().toISOString(),
    });
  }
  return queue;
}
