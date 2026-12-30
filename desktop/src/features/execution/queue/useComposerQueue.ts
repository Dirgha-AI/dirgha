/**
 * The composer's pending-message queue, wired to the Session runtime.
 *
 * Contract:
 *   - `enqueue` is optimistic and local: the message appears in the pending
 *     list immediately and nothing is sent until its turn comes.
 *   - When the running Turn ends, the head of the queue is delivered once.
 *     A delivery the runtime accepts (started, steered or queued) removes
 *     the pending copy — the service owns it from then on, and the
 *     transcript is the server's state. A delivery that fails keeps the
 *     message, marks it failed with the reason, and stops the drain so the
 *     queue does not skip over it.
 *   - `steer` delivers one queued message into the running Turn now. It is
 *     offered only when the runtime advertises mid-Turn input and a Turn is
 *     actually running; otherwise the queue explains why it is disabled.
 *
 * The queue survives re-renders and Session switches through `queueStore`;
 * a restored queue is deliberately parked until a Turn transition (or an
 * explicit "Send now"), so reopening the app never sends old text on its own.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import type { InteractiveDelivery } from "../../../app/interactiveTurnRouter";
import {
  QUEUE_LIMIT,
  enqueueMessage,
  editMessage,
  headMessage,
  isQueueFull,
  moveMessage,
  removeMessage,
  setStatus,
  steerAvailability,
  type QueuedMessage,
  type SteerAvailability,
} from "./queueModel";
import { readQueued, subscribeQueued, writeQueued } from "./queueStore";

export type QueueDelivery = "started" | "steered" | "queued";

export interface QueueNotice {
  text: string;
  tone: "info" | "error";
}

export interface ComposerQueueOptions {
  threadId: string;
  runningTurnId: string | null;
  /** The user may send at all (workspace ready, trusted, Session selected). */
  canExecute: boolean;
  /** A workspace operation is in flight; do not start another one. */
  busy: boolean;
  /** `initialize` capabilities include `turn/steer`. */
  steerAdvertised: boolean;
  send(
    prompt: string,
    skillIds: string[],
    messageId: string,
  ): Promise<InteractiveDelivery | null>;
}

export interface ComposerQueue {
  items: readonly QueuedMessage[];
  availability: SteerAvailability;
  notice: QueueNotice | null;
  dismissNotice(): void;
  enqueue(text: string, skillIds?: string[]): boolean;
  edit(id: string, text: string): void;
  remove(id: string): void;
  move(id: string, delta: number): void;
  steer(id: string): void;
  sendNow(id: string): void;
  retry(id: string): void;
}

export function useComposerQueue(options: ComposerQueueOptions): ComposerQueue {
  const { threadId, runningTurnId, canExecute, busy, steerAdvertised } =
    options;
  const { t } = useTranslation();
  const items = useSyncExternalStore(
    useCallback(
      (listener: () => void) => subscribeQueued(threadId, listener),
      [threadId],
    ),
    useCallback(() => readQueued(threadId), [threadId]),
    useCallback(() => readQueued(threadId), [threadId]),
  );
  const [notice, setNotice] = useState<QueueNotice | null>(null);

  // An informational notice is transient; a failure stays until the next
  // action so the reason is still readable.
  useEffect(() => {
    if (!notice || notice.tone !== "info") return;
    const timer = setTimeout(() => setNotice(null), 6_000);
    return () => clearTimeout(timer);
  }, [notice]);

  const sendRef = useRef(options.send);
  sendRef.current = options.send;
  const update = useCallback(
    (next: readonly QueuedMessage[]) => writeQueued(threadId, next),
    [threadId],
  );

  const availability = steerAvailability({
    advertised: steerAdvertised,
    running: runningTurnId !== null,
  });
  const availabilityRef = useRef(availability);
  availabilityRef.current = availability;

  /**
   * Deliver one queued message, in either mode. The message is only removed
   * once the runtime accepted it; any failure keeps the text and its
   * idempotency key so a retry cannot duplicate or lose it.
   */
  const deliver = async (
    item: QueuedMessage,
    mode: "queue" | "steer",
  ): Promise<boolean> => {
    const current = readQueued(threadId);
    if (!current.some((candidate) => candidate.id === item.id)) return false;
    if (mode === "steer" && !availabilityRef.current.supported) {
      if (availabilityRef.current.reason) {
        setNotice({ text: availabilityRef.current.reason, tone: "error" });
      }
      return false;
    }
    update(setStatus(current, item.id, mode === "steer" ? "steering" : "sending"));
    let delivery: InteractiveDelivery | null = null;
    try {
      delivery = await sendRef.current(item.text, item.skillIds, item.messageId);
    } catch {
      delivery = null;
    }
    const latest = readQueued(threadId);
    if (!delivery) {
      const reason =
        mode === "steer"
          ? t(
              "composer.queue.error.steer",
              "The running Turn would not take more input yet. The message is still queued.",
            )
          : t(
              "composer.queue.error.send",
              "Delivery failed. The message is still queued.",
            );
      update(setStatus(latest, item.id, "failed", reason));
      setNotice({ text: reason, tone: "error" });
      return false;
    }
    update(removeMessage(latest, item.id));
    setNotice({
      text:
        delivery === "steered"
          ? t(
              "composer.queue.notice.steered",
              "Delivered into the running Turn.",
            )
          : delivery === "queued"
            ? t(
                "composer.queue.notice.deferred",
                "The Turn was finishing, so this is queued on the service.",
              )
            : t("composer.queue.notice.started", "Started a Turn."),
      tone: "info",
    });
    return true;
  };
  const deliverRef = useRef(deliver);
  deliverRef.current = deliver;

  // A delivery attempt is never doubled up with another one.
  const dispatching = useRef(false);
  const drainRequested = useRef(false);
  // Messages added live in this window. Restored ones stay out so the drain
  // never sends a reopened Session's old text on its own.
  const liveIds = useRef(new Set<string>());
  const previousRunning = useRef<string | null>(runningTurnId);
  const previousThread = useRef(threadId);

  // Another Session's ending Turn must not release this queue: on a Session
  // change the baseline moves with the Session and pending drains are
  // forgotten.
  useEffect(() => {
    if (previousThread.current === threadId) return;
    previousThread.current = threadId;
    drainRequested.current = false;
    dispatching.current = false;
    previousRunning.current = runningTurnId;
  }, [threadId, runningTurnId]);

  // Only a Turn that actually ended asks the queue to move on.
  useEffect(() => {
    const previous = previousRunning.current;
    previousRunning.current = runningTurnId;
    if (previous && !runningTurnId) drainRequested.current = true;
  }, [runningTurnId]);

  // Deliver the head of the queue once the Session is idle again.
  useEffect(() => {
    if (!drainRequested.current || runningTurnId || busy || !canExecute) return;
    if (dispatching.current) return;
    const head = headMessage(items);
    if (!head) {
      drainRequested.current = false;
      return;
    }
    // A failed or in-flight head waits for the user; the queue never skips
    // over a message it could not deliver.
    if (head.status !== "queued") return;
    if (!liveIds.current.has(head.id)) {
      drainRequested.current = false;
      return;
    }
    drainRequested.current = false;
    dispatching.current = true;
    void deliverRef.current(head, "queue").finally(() => {
      dispatching.current = false;
    });
  }, [items, runningTurnId, busy, canExecute]);

  const enqueue = useCallback(
    (text: string, skillIds: string[] = []): boolean => {
      const current = readQueued(threadId);
      if (!text.trim()) return false;
      if (isQueueFull(current)) {
        setNotice({
          text: t(
            "composer.queue.full",
            "The queue holds {{limit}} messages. Send or cancel one first.",
            { limit: QUEUE_LIMIT },
          ),
          tone: "error",
        });
        return false;
      }
      const next = enqueueMessage(current, { text, skillIds });
      const added = next[next.length - 1];
      if (added && next.length > current.length) liveIds.current.add(added.id);
      update(next);
      // A message queued while no Turn is running is waiting only on this
      // window (busy, a finishing Turn in another Session, or a fresh
      // Session). Ask for a drain so it is delivered as soon as the composer
      // can send instead of staying parked until a Turn transition that may
      // never come. A restored queue still never sets this.
      if (!runningTurnId) drainRequested.current = true;
      setNotice({
        text: t(
          "composer.queue.notice.queued",
          "Queued. It runs after the current Turn.",
        ),
        tone: "info",
      });
      return true;
    },
    [threadId, t, update, runningTurnId],
  );

  const edit = useCallback(
    (id: string, text: string) => update(editMessage(readQueued(threadId), id, text)),
    [threadId, update],
  );

  const remove = useCallback(
    (id: string) => update(removeMessage(readQueued(threadId), id)),
    [threadId, update],
  );

  const move = useCallback(
    (id: string, delta: number) =>
      update(moveMessage(readQueued(threadId), id, delta)),
    [threadId, update],
  );

  const steer = useCallback(
    (id: string) => {
      const item = readQueued(threadId).find((candidate) => candidate.id === id);
      if (!item || item.status === "sending" || item.status === "steering") {
        return;
      }
      void deliverRef.current(item, "steer");
    },
    [threadId],
  );

  const sendNow = useCallback(
    (id: string) => {
      if (runningTurnId) return;
      const item = readQueued(threadId).find((candidate) => candidate.id === id);
      if (!item || !canExecute || busy) return;
      void deliverRef.current(item, "queue");
    },
    [busy, canExecute, runningTurnId, threadId],
  );

  const retry = useCallback(
    (id: string) => {
      update(setStatus(readQueued(threadId), id, "queued"));
      if (!runningTurnId) drainRequested.current = true;
    },
    [runningTurnId, threadId, update],
  );

  return {
    items,
    availability,
    notice,
    dismissNotice: () => setNotice(null),
    enqueue,
    edit,
    remove,
    move,
    steer,
    sendNow,
    retry,
  };
}
