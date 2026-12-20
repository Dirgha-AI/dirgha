/**
 * Inbox toolbar: search, kind/unread filters and bulk actions.
 *
 * Kept separate from the page so the list/keyboard logic stays under the
 * module size limit. All state is owned by the page.
 */

import { Search, X } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";

import { filterLabelDefault } from "./inboxModel";
import { INBOX_FILTERS, type InboxFilter } from "./inboxTypes";
import styles from "./NotificationInboxPage.module.css";

export interface NotificationInboxToolbarProps {
  filter: InboxFilter;
  search: string;
  unreadTotal: number;
  entryCount: number;
  busy: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onFilterChange(filter: InboxFilter): void;
  onSearchChange(search: string): void;
  onMarkAllRead(): void;
  onClearAll(): void;
}

export function NotificationInboxToolbar({
  filter,
  search,
  unreadTotal,
  entryCount,
  busy,
  searchInputRef,
  onFilterChange,
  onSearchChange,
  onMarkAllRead,
  onClearAll,
}: NotificationInboxToolbarProps) {
  const { t } = useTranslation();
  return (
    <div className={styles.toolbar}>
      <label className={styles.searchBox}>
        <Search size={14} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          value={search}
          aria-label={t("notifications.inbox.search", "Search notifications")}
          placeholder={t(
            "notifications.inbox.searchPlaceholder",
            "Search notifications",
          )}
          onChange={(event) => onSearchChange(event.target.value)}
        />
        {search ? (
          <button
            type="button"
            className={styles.clearSearch}
            aria-label={t("notifications.inbox.clearSearch", "Clear search")}
            onClick={() => {
              onSearchChange("");
              searchInputRef.current?.focus();
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
      </label>
      <div
        className={styles.filters}
        role="group"
        aria-label={t("notifications.inbox.filters", "Filter notifications")}
      >
        {INBOX_FILTERS.map((value) => (
          <button
            key={value}
            type="button"
            data-filter={value}
            aria-pressed={filter === value}
            onClick={() => onFilterChange(value)}
          >
            {t(
              `notifications.inbox.filter.${value}`,
              filterLabelDefault(value),
            )}
          </button>
        ))}
      </div>
      <div className={styles.bulkActions}>
        <button
          type="button"
          disabled={unreadTotal === 0 || busy}
          onClick={onMarkAllRead}
        >
          {t("notifications.inbox.markAllRead", "Mark all read")}
        </button>
        <button
          type="button"
          disabled={entryCount === 0 || busy}
          onClick={onClearAll}
        >
          {t("notifications.inbox.clearAll", "Clear all")}
        </button>
      </div>
    </div>
  );
}
