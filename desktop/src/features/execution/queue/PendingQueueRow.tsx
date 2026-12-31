/**
 * One row of the pending queue: the message, its position, and the actions
 * that keep it under the user's control (steer into the running Turn, edit,
 * move, cancel). Rows are presentational — the queue above owns the list,
 * the announcements and where focus lands after a change.
 */

import {
  ArrowDown,
  ArrowUp,
  CornerUpRight,
  Pencil,
  Send,
  X,
} from "lucide-react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import type { QueuedMessage, SteerAvailability } from "./queueModel";
import styles from "./PendingQueue.module.css";

export interface PendingQueueRowProps {
  item: QueuedMessage;
  /** 1-based position shown to the user. */
  number: number;
  total: number;
  compact: boolean;
  running: boolean;
  availability: SteerAvailability;
  busy: boolean;
  disabledReason: string | null;
  reasonId: string;
  editing: boolean;
  draft: string;
  registerRow(id: string, node: HTMLElement | null): void;
  onDraft(text: string): void;
  onRowKeys(event: KeyboardEvent<HTMLElement>, item: QueuedMessage): void;
  onEditKeys(
    event: KeyboardEvent<HTMLTextAreaElement>,
    item: QueuedMessage,
    text: string,
  ): void;
  onStartEdit(item: QueuedMessage): void;
  onSaveEdit(item: QueuedMessage): void;
  onCancelEdit(item: QueuedMessage): void;
  onRemove(item: QueuedMessage): void;
  onMove(item: QueuedMessage, delta: number): void;
  onSteer(id: string): void;
  onSendNow(id: string): void;
  onRetry(id: string): void;
}

export function PendingQueueRow(props: PendingQueueRowProps) {
  const {
    item,
    number,
    total,
    compact,
    running,
    availability,
    busy,
    disabledReason,
    reasonId,
    editing,
    draft,
    registerRow,
    onDraft,
    onRowKeys,
    onEditKeys,
    onStartEdit,
    onSaveEdit,
    onCancelEdit,
    onRemove,
    onMove,
    onSteer,
    onSendNow,
    onRetry,
  } = props;
  const { t } = useTranslation();
  const inFlight = item.status === "sending" || item.status === "steering";
  const summary = item.text.replace(/\s+/g, " ").trim();
  const steeredLabel = t(
    "composer.queue.steerLabel",
    "Steer message {{number}} into the running Turn",
    { number },
  );

  return (
    <li
      ref={(node) => registerRow(item.id, node)}
      className={styles.row}
      data-status={item.status}
      onKeyDown={(event) => onRowKeys(event, item)}
    >
      <span className={styles.position} aria-hidden="true">
        {number}
      </span>
      {editing ? (
        <div className={styles.editor}>
          <label className={styles.srOnly} htmlFor={`queue-edit-${item.id}`}>
            {t("composer.queue.editField", "Edit queued message {{number}}", {
              number,
            })}
          </label>
          <textarea
            id={`queue-edit-${item.id}`}
            className={styles.editorField}
            value={draft}
            rows={2}
            autoFocus
            onChange={(event) => onDraft(event.target.value)}
            onKeyDown={(event) => onEditKeys(event, item, draft)}
          />
          <span className={styles.actions}>
            <button
              type="button"
              className={styles.primary}
              onClick={() => onSaveEdit(item)}
              disabled={!draft.trim()}
            >
              {t("composer.queue.save", "Save")}
            </button>
            <button
              type="button"
              className={styles.action}
              onClick={() => onCancelEdit(item)}
            >
              {t("composer.queue.cancelEdit", "Keep as it was")}
            </button>
          </span>
        </div>
      ) : (
        <>
          <span className={styles.text} title={item.text} dir="auto">
            {summary}
          </span>
          <span className={styles.actions}>
            {running ? (
              <button
                type="button"
                data-queue-action="primary"
                className={styles.primary}
                aria-label={steeredLabel}
                aria-describedby={availability.supported ? undefined : reasonId}
                title={
                  availability.supported
                    ? steeredLabel
                    : availability.reason ?? undefined
                }
                disabled={
                  !availability.supported || busy || inFlight || disabledReason !== null
                }
                onClick={() => onSteer(item.id)}
              >
                <CornerUpRight size={12} aria-hidden="true" />
                {t("composer.queue.steer", "Steer")}
              </button>
            ) : (
              <button
                type="button"
                data-queue-action="primary"
                className={styles.primary}
                aria-label={t(
                  "composer.queue.sendLabel",
                  "Send message {{number}} now",
                  { number },
                )}
                disabled={busy || inFlight || disabledReason !== null}
                onClick={() => onSendNow(item.id)}
              >
                <Send size={12} aria-hidden="true" />
                {t("composer.queue.sendNow", "Send now")}
              </button>
            )}
            <button
              type="button"
              data-queue-action="edit"
              className={styles.action}
              aria-label={t("composer.queue.editLabel", "Edit message {{number}}", {
                number,
              })}
              disabled={inFlight}
              onClick={() => onStartEdit(item)}
            >
              <Pencil size={12} aria-hidden="true" />
              {compact ? null : t("composer.queue.edit", "Edit")}
            </button>
            <button
              type="button"
              data-queue-action="earlier"
              className={styles.action}
              aria-label={t(
                "composer.queue.earlierLabel",
                "Move message {{number}} earlier",
                { number },
              )}
              disabled={number === 1 || inFlight}
              onClick={() => onMove(item, -1)}
            >
              <ArrowUp size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              data-queue-action="later"
              className={styles.action}
              aria-label={t(
                "composer.queue.laterLabel",
                "Move message {{number}} later",
                { number },
              )}
              disabled={number === total || inFlight}
              onClick={() => onMove(item, 1)}
            >
              <ArrowDown size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              data-queue-action="cancel"
              className={styles.action}
              aria-label={t(
                "composer.queue.cancelLabel",
                "Cancel message {{number}}",
                { number },
              )}
              disabled={inFlight}
              onClick={() => onRemove(item)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        </>
      )}
      {item.status === "failed" ? (
        <p className={styles.failure} role="alert">
          <span>
            {item.error ??
              t(
                "composer.queue.error.kept",
                "Not delivered. The message is still queued.",
              )}
          </span>
          <button
            type="button"
            className={styles.retry}
            onClick={() => onRetry(item.id)}
          >
            {t("composer.queue.retry", "Try again")}
          </button>
        </p>
      ) : null}
      {inFlight ? <span className={styles.inFlight} aria-hidden="true" /> : null}
    </li>
  );
}

export default PendingQueueRow;
