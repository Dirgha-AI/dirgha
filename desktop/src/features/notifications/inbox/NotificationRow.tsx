/**
 * One notification row in the inbox list: kind, title, body preview,
 * timestamp, read state, dismiss and the deep link the payload carries.
 *
 * The main button is the row's roving-focus stop: Enter opens (or marks read
 * when there is no target), Delete dismisses, and the sibling buttons mark
 * read/unread or dismiss without stealing the row's link.
 */

import { Check, Circle, ExternalLink, X } from "lucide-react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import type { NotificationEntry } from "../notificationCenter.logic";
import {
  bodyPreview,
  formatInboxTimestamp,
  isoInboxTimestamp,
  kindLabelDefault,
} from "./inboxModel";
import type { InboxDeepLink, InboxLayout } from "./inboxTypes";
import styles from "./NotificationRow.module.css";

export interface NotificationRowProps {
  entry: NotificationEntry;
  active: boolean;
  layout: InboxLayout;
  link: InboxDeepLink | null;
  buttonRef?: (node: HTMLButtonElement | null) => void;
  onFocus(): void;
  onActivate(entry: NotificationEntry, link: InboxDeepLink | null): void;
  onToggleRead(entry: NotificationEntry): void;
  onDismiss(entry: NotificationEntry): void;
}

export function NotificationRow({
  entry,
  active,
  layout,
  link,
  buttonRef,
  onFocus,
  onActivate,
  onToggleRead,
  onDismiss,
}: NotificationRowProps) {
  const { t } = useTranslation();
  const preview = bodyPreview(entry.body);
  const kind = t(
    `notifications.kind.${entry.category}`,
    kindLabelDefault(entry.category),
  );
  const linkLabel = link
    ? link.kind === "session"
      ? t("notifications.inbox.link.session", "Session")
      : t("notifications.inbox.link.file", "File")
    : null;
  const linkDetail = link
    ? link.kind === "session"
      ? link.filePath ?? link.threadId
      : link.filePath
    : null;
  const openLabel = link
    ? t("notifications.inbox.openLink", "Open {{kind}}: {{title}}", {
        kind:
          link.kind === "session"
            ? t("notifications.inbox.link.sessionLower", "session")
            : t("notifications.inbox.link.fileLower", "file"),
        title: entry.title,
      })
    : entry.title;
  const timestamp = formatInboxTimestamp(entry.createdAt);

  return (
    <li
      className={styles.row}
      data-inbox-row=""
      data-layout={layout}
      data-unread={!entry.read || undefined}
      data-kind={entry.category}
      data-active={active || undefined}
    >
      <button
        ref={buttonRef}
        type="button"
        className={styles.entryButton}
        data-inbox-row-main=""
        tabIndex={active ? 0 : -1}
        aria-label={openLabel}
        onClick={() => onActivate(entry, link)}
        onFocus={onFocus}
        onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onActivate(entry, link);
          } else if (event.key === "Delete") {
            event.preventDefault();
            onDismiss(entry);
          }
        }}
      >
        <span className={styles.entryMeta}>
          <span className={styles.kind} data-kind={entry.category}>
            {kind}
          </span>
          {!entry.read ? (
            <span className={styles.unreadDot} aria-hidden="true" />
          ) : null}
          <time
            className={styles.entryTime}
            dateTime={isoInboxTimestamp(entry.createdAt)}
          >
            {timestamp}
          </time>
        </span>
        <span className={styles.entryTitle}>{entry.title}</span>
        {preview ? (
          <span className={styles.entryBody} title={entry.body}>
            {preview}
          </span>
        ) : null}
        {link ? (
          <span
            className={styles.linkHint}
            data-deep-link={`${link.kind}:${
              link.kind === "session" ? link.threadId : link.filePath
            }`}
          >
            <ExternalLink size={11} aria-hidden="true" />
            <span>
              {linkLabel} · {linkDetail}
            </span>
          </span>
        ) : null}
      </button>
      <div className={styles.rowActions}>
        <button
          type="button"
          className={styles.rowAction}
          aria-label={
            entry.read
              ? t(
                  "notifications.inbox.markUnreadFor",
                  "Mark as unread: {{title}}",
                  { title: entry.title },
                )
              : t("notifications.inbox.markReadFor", "Mark as read: {{title}}", {
                  title: entry.title,
                })
          }
          title={
            entry.read
              ? t("notifications.inbox.markUnread", "Mark as unread")
              : t("notifications.inbox.markRead", "Mark as read")
          }
          onClick={() => onToggleRead(entry)}
        >
          {entry.read ? (
            <Circle size={13} aria-hidden="true" />
          ) : (
            <Check size={13} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className={styles.rowAction}
          aria-label={t("notifications.dismiss", "Dismiss {{title}}", {
            title: entry.title,
          })}
          title={t("notifications.dismissShort", "Dismiss")}
          onClick={() => onDismiss(entry)}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </li>
  );
}
