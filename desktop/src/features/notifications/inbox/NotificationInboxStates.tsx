/**
 * Honest inbox states: loading, offline, error, empty and no-match.
 *
 * Each state says exactly what is true; no state substitutes sample entries.
 */

import { Inbox } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { InboxPhase } from "./inboxTypes";
import styles from "./NotificationInboxPage.module.css";

export interface NotificationInboxStatesProps {
  phase: InboxPhase;
  entryCount: number;
  filteredCount: number;
  message: string;
  onRetry(): void;
  onResetFilters(): void;
}

export function NotificationInboxStates({
  phase,
  entryCount,
  filteredCount,
  message,
  onRetry,
  onResetFilters,
}: NotificationInboxStatesProps) {
  const { t } = useTranslation();
  return (
    <>
      {phase === "loading" && entryCount === 0 ? (
        <p className={styles.state} role="status">
          {t("notifications.inbox.loading", "Reading notifications…")}
        </p>
      ) : null}

      {phase === "offline" ? (
        <div className={styles.stateCard} role="alert" data-state="offline">
          <h2>
            {t("notifications.inbox.offlineTitle", "Notifications are offline")}
          </h2>
          <p>
            {message ||
              t(
                "notifications.inbox.offline",
                "The local notification store can't be read right now.",
              )}
          </p>
          <button type="button" onClick={onRetry}>
            {t("notifications.inbox.retry", "Retry")}
          </button>
        </div>
      ) : null}

      {phase === "error" ? (
        <div className={styles.stateCard} role="alert" data-state="error">
          <h2>
            {t(
              "notifications.inbox.errorTitle",
              "Could not read notifications",
            )}
          </h2>
          <p>
            {message ||
              t(
                "notifications.inbox.error",
                "Could not read notifications from the local store.",
              )}
          </p>
          <button type="button" onClick={onRetry}>
            {t("notifications.inbox.retry", "Retry")}
          </button>
        </div>
      ) : null}

      {phase === "ready" && entryCount === 0 ? (
        <div className={styles.stateCard} role="status" data-state="empty">
          <Inbox size={22} aria-hidden="true" />
          <h2>{t("notifications.inbox.emptyTitle", "No notifications yet")}</h2>
          <p>
            {t(
              "notifications.inbox.empty",
              "Approvals, finished runs and errors recorded on this machine appear here.",
            )}
          </p>
        </div>
      ) : null}

      {phase === "ready" && entryCount > 0 && filteredCount === 0 ? (
        <div className={styles.stateCard} role="status" data-state="no-matches">
          <h2>
            {t("notifications.inbox.noMatchesTitle", "No notifications match")}
          </h2>
          <p>
            {t(
              "notifications.inbox.noMatches",
              "Try a different filter or search term.",
            )}
          </p>
          <button type="button" onClick={onResetFilters}>
            {t("notifications.inbox.resetFilters", "Clear filters")}
          </button>
        </div>
      ) : null}
    </>
  );
}
