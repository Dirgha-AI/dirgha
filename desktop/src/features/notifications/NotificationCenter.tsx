/**
 * The in-app notification center: a status-bar bell with an unread badge and
 * an anchored list. It is the fallback the OS permission state is reported
 * against, never a replacement for the blocking approval itself.
 *
 * The panel reads its width class from the same two layout breakpoints as the
 * rest of the shell and exposes it as `data-width` so the CSS (and the tests)
 * see one decision instead of repeating media queries.
 */

import { Bell, CheckCheck, Trash2, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { FLOATING_REVIEW, NARROW_LAYOUT } from "../../app/layout";
import { useMediaQuery } from "../../app/useMediaQuery";
import { Dialog } from "../../components/Dialog";
import {
  unreadCounts,
  type NotificationCenterState,
  type NotificationEntry,
} from "./notificationCenter.logic";
import type { OsNotificationPermission } from "./types";
import styles from "./NotificationCenter.module.css";

export interface NotificationCenterProps {
  center: NotificationCenterState;
  permission: OsNotificationPermission;
  onMarkRead(id: string): void;
  onMarkAllRead(): void;
  onDismiss(id: string): void;
  onClear(): void;
  onOpen(entry: NotificationEntry): void;
  /** Ask the OS for permission on a user gesture; omit where it cannot ask. */
  onRequestPermission?(): void;
}

function badgeText(total: number): string {
  return total > 9 ? "9+" : String(total);
}

function formatTime(createdAt: number): string {
  try {
    return new Date(createdAt).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function isoTime(createdAt: number): string | undefined {
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function NotificationCenter({
  center,
  permission,
  onMarkRead,
  onMarkAllRead,
  onDismiss,
  onClear,
  onOpen,
  onRequestPermission,
}: NotificationCenterProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const narrow = useMediaQuery(NARROW_LAYOUT);
  const medium = useMediaQuery(FLOATING_REVIEW);
  const width = narrow ? "narrow" : medium ? "medium" : "wide";
  const counts = useMemo(() => unreadCounts(center.entries), [center.entries]);
  const triggerLabel =
    counts.total > 0
      ? t("notifications.triggerUnread", "Notifications, {{count}} unread", {
          count: counts.total,
        })
      : t("notifications.trigger", "Notifications");

  return (
    <div className={styles.root} data-width={width} ref={rootRef}>
      <button
        type="button"
        className={styles.trigger}
        aria-label={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <Bell size={13} aria-hidden="true" />
        {counts.total > 0 ? (
          <span className={styles.badge} aria-hidden="true" data-unread={counts.total}>
            {badgeText(counts.total)}
          </span>
        ) : null}
      </button>
      {open ? (
        <Dialog
          className={styles.panel}
          label={t("notifications.panel", "Notifications")}
          onClose={() => setOpen(false)}
          dismissOnPressOutside={rootRef}
        >
          <header className={styles.header}>
            <h2 className={styles.title}>
              {t("notifications.title", "Notifications")}
              {counts.total > 0 ? (
                <span className={styles.count}>
                  {t("notifications.unread", "{{count}} unread", {
                    count: counts.total,
                  })}
                </span>
              ) : null}
            </h2>
            <div className={styles.headerActions}>
              <button
                type="button"
                disabled={counts.total === 0}
                onClick={onMarkAllRead}
                aria-label={t("notifications.markAllRead", "Mark all read")}
                title={t("notifications.markAllRead", "Mark all read")}
              >
                <CheckCheck size={13} />
              </button>
              <button
                type="button"
                disabled={center.entries.length === 0}
                onClick={onClear}
                aria-label={t("notifications.clear", "Clear all")}
                title={t("notifications.clear", "Clear all")}
              >
                <Trash2 size={13} />
              </button>
            </div>
          </header>

          {permission === "denied" ? (
            <p
              className={styles.permission}
              data-permission="denied"
              role="status"
            >
              {t(
                "notifications.permission.denied",
                "Desktop alerts are blocked. Notifications stay in this list.",
              )}
            </p>
          ) : permission === "unsupported" ? (
            <p
              className={styles.permission}
              data-permission="unsupported"
              role="status"
            >
              {t(
                "notifications.permission.unsupported",
                "This host has no desktop alerts. Notifications stay in this list.",
              )}
            </p>
          ) : permission === "default" ? (
            <p
              className={styles.permission}
              data-permission="default"
              role="status"
            >
              {t(
                "notifications.permission.default",
                "Desktop alerts are off until you allow them.",
              )}
              {onRequestPermission ? (
                <button
                  type="button"
                  className={styles.permissionAction}
                  onClick={onRequestPermission}
                >
                  {t("notifications.permission.enable", "Enable")}
                </button>
              ) : null}
            </p>
          ) : null}

          {center.entries.length === 0 ? (
            <p className={styles.empty}>
              {t(
                "notifications.empty",
                "Nothing waiting. Approvals and run updates land here.",
              )}
            </p>
          ) : (
            <ul className={styles.list} aria-label={t("notifications.list", "Notification list")}>
              {center.entries.map((entry) => (
                <li key={entry.id} className={styles.row} data-unread={!entry.read || undefined}>
                  <button
                    type="button"
                    className={styles.entry}
                    aria-label={t("notifications.open", "Open {{title}}", {
                      title: entry.title,
                    })}
                    onClick={() => {
                      onMarkRead(entry.id);
                      onOpen(entry);
                    }}
                  >
                    <span className={styles.entryTitle}>{entry.title}</span>
                    <span className={styles.entryBody}>{entry.body}</span>
                    <time className={styles.entryTime} dateTime={isoTime(entry.createdAt)}>
                      {formatTime(entry.createdAt)}
                    </time>
                  </button>
                  <button
                    type="button"
                    className={styles.dismiss}
                    aria-label={t("notifications.dismiss", "Dismiss {{title}}", {
                      title: entry.title,
                    })}
                    title={t("notifications.dismissShort", "Dismiss")}
                    onClick={() => onDismiss(entry.id)}
                  >
                    <X size={12} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Dialog>
      ) : null}
    </div>
  );
}
