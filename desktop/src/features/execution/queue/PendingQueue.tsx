/**
 * The pending-message list above the composer.
 *
 * A message queued while a Turn runs is shown here — with its position — so
 * the contract is visible: it is kept, it is not interleaved into the
 * running request, and it will run in order. Every row can be steered into
 * the running Turn (when the runtime takes mid-Turn input), edited,
 * reordered or cancelled, and each of those is a real button: focus order,
 * labels and Alt+Arrow reordering work without a pointer.
 *
 * When steering cannot work the reason is written down next to the disabled
 * action instead of a click that fails later.
 */

import { Clock3 } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { COMPOSER_QUEUE_COMPACT } from "../../../app/layout";
import { useMediaQuery } from "../../../app/useMediaQuery";
import { PendingQueueRow } from "./PendingQueueRow";
import type { QueuedMessage, SteerAvailability } from "./queueModel";
import styles from "./PendingQueue.module.css";

export interface PendingQueueProps {
  items: readonly QueuedMessage[];
  /** A Turn is running, so a queued message can be steered into it. */
  running: boolean;
  availability: SteerAvailability;
  /** A workspace operation is in flight. */
  busy: boolean;
  /** Why the composer cannot send at all right now, if it cannot. */
  disabledReason: string | null;
  onEdit(id: string, text: string): void;
  onRemove(id: string): void;
  onMove(id: string, delta: number): void;
  onSteer(id: string): void;
  onSendNow(id: string): void;
  onRetry(id: string): void;
}

export function PendingQueue(props: PendingQueueProps) {
  const {
    items,
    running,
    availability,
    busy,
    disabledReason,
    onEdit,
    onRemove,
    onMove,
    onSteer,
    onSendNow,
    onRetry,
  } = props;
  const { t } = useTranslation();
  const compact = useMediaQuery(COMPOSER_QUEUE_COMPACT);
  const headingId = useId();
  const reasonId = useId();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const rowRefs = useRef(new Map<string, HTMLElement | null>());
  const focusAfterRender = useRef<{ id: string; action: string } | null>(null);

  // One focus policy for every change: the edited row's Edit button, the
  // moved row's equivalent action (or its Edit button when that action was
  // disabled at the list edge), the next/previous row's primary action on
  // removal. Focus never falls back to <body> while a row is still there.
  useEffect(() => {
    const target = focusAfterRender.current;
    if (!target) return;
    focusAfterRender.current = null;
    const row = rowRefs.current.get(target.id);
    if (!row) return;
    const preferred = row.querySelector<HTMLButtonElement>(
      `[data-queue-action="${target.action}"]:not(:disabled)`,
    );
    const fallback = row.querySelector<HTMLButtonElement>(
      '[data-queue-action="edit"]:not(:disabled)',
    );
    (preferred ?? fallback)?.focus();
  }, [items, editingId]);

  // An edited message that disappeared (removed elsewhere) closes its editor.
  useEffect(() => {
    if (editingId && !items.some((item) => item.id === editingId)) {
      setEditingId(null);
      setDraft("");
    }
  }, [editingId, items]);

  if (items.length === 0) return null;

  const focusNext = (id: string) => {
    const index = items.findIndex((item) => item.id === id);
    const next = (items[index + 1] ?? items[index - 1])?.id;
    focusAfterRender.current = next ? { id: next, action: "primary" } : null;
  };

  const handleSave = (item: QueuedMessage) => {
    const text = draft.trim();
    if (!text) return;
    const number = items.findIndex((candidate) => candidate.id === item.id) + 1;
    onEdit(item.id, text);
    setEditingId(null);
    setDraft("");
    setAnnouncement(
      t("composer.queue.announcement.saved", "Message {{number}} updated.", {
        number,
      }),
    );
    focusAfterRender.current = { id: item.id, action: "edit" };
  };

  const handleCancel = (item: QueuedMessage) => {
    setEditingId(null);
    setDraft("");
    focusAfterRender.current = { id: item.id, action: "edit" };
  };

  const editKeys = (
    event: KeyboardEvent<HTMLTextAreaElement>,
    item: QueuedMessage,
    text: string,
  ) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setDraft(text);
      handleCancel(item);
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      handleSave(item);
    }
  };

  const rowKeys = (event: KeyboardEvent<HTMLElement>, item: QueuedMessage) => {
    if ((event.target as HTMLElement).tagName === "TEXTAREA") return;
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) {
      return;
    }
    const index = items.findIndex((candidate) => candidate.id === item.id);
    const delta = event.key === "ArrowUp" ? -1 : 1;
    const to = index + delta;
    if (index < 0 || to < 0 || to >= items.length) return;
    event.preventDefault();
    focusAfterRender.current = {
      id: item.id,
      action: delta < 0 ? "earlier" : "later",
    };
    onMove(item.id, delta);
    setAnnouncement(
      t(
        "composer.queue.announcement.moved",
        "Message {{number}} moved to position {{position}}.",
        { number: index + 1, position: to + 1 },
      ),
    );
  };

  const handleMove = (item: QueuedMessage, delta: number) => {
    const index = items.findIndex((candidate) => candidate.id === item.id);
    focusAfterRender.current = {
      id: item.id,
      action: delta < 0 ? "earlier" : "later",
    };
    onMove(item.id, delta);
    setAnnouncement(
      t(
        "composer.queue.announcement.moved",
        "Message {{number}} moved to position {{position}}.",
        { number: index + 1, position: index + 1 + delta },
      ),
    );
  };

  const handleRemove = (item: QueuedMessage) => {
    const number = items.findIndex((candidate) => candidate.id === item.id) + 1;
    focusNext(item.id);
    onRemove(item.id);
    setAnnouncement(
      t("composer.queue.announcement.removed", "Message {{number}} cancelled.", {
        number,
      }),
    );
  };

  return (
    <section
      className={styles.pending}
      data-layout={compact ? "compact" : "wide"}
      data-count={items.length}
      aria-labelledby={headingId}
    >
      <header className={styles.header}>
        <Clock3 size={12} aria-hidden="true" />
        <h2 className={styles.title} id={headingId}>
          {t("composer.queue.title", "Waiting to run ({{count}})", {
            count: items.length,
          })}
        </h2>
        <span className={styles.order}>
          {running
            ? t(
                "composer.queue.orderRunning",
                "In order after this Turn · steer to send one now",
              )
            : t(
                "composer.queue.orderIdle",
                "In order · the first one starts the next Turn",
              )}
        </span>
      </header>

      {availability.supported ? null : (
        <p className={styles.reason} id={reasonId}>
          {availability.reasonKey
            ? t(availability.reasonKey, availability.reason ?? "")
            : availability.reason}
        </p>
      )}
      {disabledReason ? <p className={styles.reason}>{disabledReason}</p> : null}

      <ol
        className={styles.list}
        aria-label={t("composer.queue.list", "Queued messages")}
      >
        {items.map((item, index) => (
          <PendingQueueRow
            key={item.id}
            item={item}
            number={index + 1}
            total={items.length}
            compact={compact}
            running={running}
            availability={availability}
            busy={busy}
            disabledReason={disabledReason}
            reasonId={reasonId}
            editing={editingId === item.id}
            draft={draft}
            registerRow={(id, node) => {
              if (node) rowRefs.current.set(id, node);
              else rowRefs.current.delete(id);
            }}
            onDraft={setDraft}
            onRowKeys={rowKeys}
            onEditKeys={editKeys}
            onStartEdit={(candidate) => {
              setEditingId(candidate.id);
              setDraft(candidate.text);
            }}
            onSaveEdit={handleSave}
            onCancelEdit={handleCancel}
            onRemove={handleRemove}
            onMove={handleMove}
            onSteer={onSteer}
            onSendNow={onSendNow}
            onRetry={onRetry}
          />
        ))}
      </ol>
      <p className={styles.srOnly} role="status" aria-live="polite">
        {announcement}
      </p>
    </section>
  );
}

export default PendingQueue;
