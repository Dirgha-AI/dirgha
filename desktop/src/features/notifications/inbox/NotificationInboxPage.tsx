/**
 * Standalone notification inbox over an injectable `NotificationInboxClient`:
 * filters/search, read/unread, dismiss/clear with confirmation, deep links
 * and distinct loading/offline/error/empty/no-match states. Nothing is
 * invented when the store cannot be read.
 */

import { RefreshCw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";

import { useMediaQuery } from "../../../app/useMediaQuery";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import type {
  NotificationCenterAction,
  NotificationEntry,
} from "../notificationCenter.logic";
import { unavailableNotificationInboxClient } from "./inboxClient";
import { deepLinkFor, filterInboxEntries, inboxUnreadTotal } from "./inboxModel";
import {
  INBOX_COMPACT_QUERY,
  INBOX_MEDIUM_QUERY,
  type InboxDeepLink,
  type InboxFilter,
  type InboxLayout,
  type InboxPhase,
  type NotificationInboxClient,
  type NotificationInboxLoadResult,
} from "./inboxTypes";
import { NotificationInboxStates } from "./NotificationInboxStates";
import { NotificationInboxToolbar } from "./NotificationInboxToolbar";
import { NotificationRow } from "./NotificationRow";
import styles from "./NotificationInboxPage.module.css";

export interface NotificationInboxPageProps {
  /** Injectable source; defaults to a fail-closed offline client. */
  client?: NotificationInboxClient;
  /** Called with the entry and the deep link its payload carries. */
  onOpen?(entry: NotificationEntry, link: InboxDeepLink): void;
}

export function NotificationInboxPage({
  client = unavailableNotificationInboxClient,
  onOpen,
}: NotificationInboxPageProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery(INBOX_COMPACT_QUERY);
  const medium = useMediaQuery(INBOX_MEDIUM_QUERY);
  const layout: InboxLayout = compact ? "compact" : medium ? "medium" : "wide";
  const [phase, setPhase] = useState<InboxPhase>("loading");
  const [message, setMessage] = useState("");
  const [entries, setEntries] = useState<NotificationEntry[]>([]);
  const [dropped, setDropped] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [search, setSearch] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRef = useRef<string | "search" | null>(null);

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setRefreshing(true);
    setActionError(null);
    try {
      const result: NotificationInboxLoadResult = await client.load(
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.kind === "ok") {
        setEntries(result.entries);
        setDropped(result.dropped);
        setPhase("ready");
        setMessage("");
        return;
      }
      setPhase(result.kind);
      setMessage(result.message);
      setEntries([]);
      setDropped(0);
    } catch (error) {
      if (controller.signal.aborted) return;
      setPhase("error");
      setMessage(
        error instanceof Error && error.message.trim()
          ? error.message
          : t(
              "notifications.inbox.error",
              "Could not read notifications from the local store.",
            ),
      );
      setEntries([]);
      setDropped(0);
    } finally {
      if (!controller.signal.aborted) setRefreshing(false);
    }
  }, [client, t]);

  useEffect(() => {
    void load();
    return () => controllerRef.current?.abort();
  }, [load]);

  const filtered = useMemo(
    () => filterInboxEntries(entries, { filter, search }),
    [entries, filter, search],
  );
  const unreadTotal = useMemo(() => inboxUnreadTotal(entries), [entries]);

  useEffect(() => {
    setActiveIndex((current) =>
      filtered.length === 0 ? 0 : Math.min(current, filtered.length - 1),
    );
  }, [filtered.length]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    pendingFocusRef.current = null;
    if (pending === "search") {
      searchRef.current?.focus();
      return;
    }
    const node = rowRefs.current.get(pending);
    if (node) node.focus();
    else searchRef.current?.focus();
  }, [filtered]);

  const mutate = useCallback(
    async (action: NotificationCenterAction) => {
      setBusy(true);
      setActionError(null);
      try {
        const result = await client.dispatch(action);
        if (result.kind === "ok") {
          setEntries(result.entries);
          setDropped(result.dropped);
          setPhase("ready");
          setMessage("");
          return result;
        }
        setActionError(result.message);
        return result;
      } catch (error) {
        setActionError(
          error instanceof Error && error.message.trim()
            ? error.message
            : t(
                "notifications.inbox.actionError",
                "Could not update notifications.",
              ),
        );
        return null;
      } finally {
        setBusy(false);
      }
    },
    [client, t],
  );

  const activate = useCallback((entry: NotificationEntry, link: InboxDeepLink | null) => {
    if (!entry.read) void mutate({ type: "mark-read", id: entry.id });
    if (link) onOpen?.(entry, link);
  }, [mutate, onOpen]);

  const toggleRead = useCallback((entry: NotificationEntry) => {
    void mutate({ type: entry.read ? "mark-unread" : "mark-read", id: entry.id });
  }, [mutate]);

  const dismiss = useCallback(
    (entry: NotificationEntry) => {
      const remaining = filtered.filter((item) => item.id !== entry.id);
      const next =
        remaining.length === 0
          ? "search"
          : remaining[Math.min(activeIndex, remaining.length - 1)]?.id ??
            "search";
      pendingFocusRef.current = next;
      void mutate({ type: "dismiss", id: entry.id });
      setActiveIndex((current) =>
        remaining.length === 0 ? 0 : Math.min(current, remaining.length - 1),
      );
    },
    [activeIndex, filtered, mutate],
  );

  const moveFocus = useCallback(
    (nextIndex: number) => {
      if (filtered.length === 0) return;
      const clamped = Math.max(0, Math.min(filtered.length - 1, nextIndex));
      setActiveIndex(clamped);
      const target = filtered[clamped];
      if (target) rowRefs.current.get(target.id)?.focus();
    },
    [filtered],
  );

  const handleListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !target.hasAttribute("data-inbox-row-main")
    ) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveFocus(activeIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(activeIndex - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocus(filtered.length - 1);
    }
  };

  const selectFilter = (next: InboxFilter) => {
    setFilter(next);
    setActiveIndex(0);
  };

  const clearAll = async () => {
    const result = await mutate({ type: "clear" });
    setConfirmClear(false);
    if (result?.kind === "ok") pendingFocusRef.current = "search";
  };

  return (
    <section
      className={styles.page}
      data-testid="notification-inbox-page"
      data-layout={layout}
      data-status={phase}
      aria-labelledby="inbox-title"
    >
      <header className={styles.pageHeader}>
        <div className={styles.heading}>
          <h1 id="inbox-title">
            {t("notifications.inbox.title", "Notifications")}
          </h1>
          <p className={styles.description}>
            {t(
              "notifications.inbox.description",
              "Approvals, finished runs and errors recorded on this machine. Everything stays local.",
            )}
          </p>
        </div>
        <div className={styles.headerMeta}>
          <span
            className={styles.unreadBadge}
            data-testid="inbox-unread-badge"
            data-unread={unreadTotal}
            aria-label={t(
              "notifications.inbox.unreadCount",
              "{{count}} unread",
              { count: unreadTotal },
            )}
          >
            {unreadTotal > 99 ? "99+" : unreadTotal}
          </span>
          <button
            type="button"
            className={styles.refreshButton}
            onClick={() => void load()}
            disabled={refreshing}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {refreshing
              ? t("notifications.inbox.refreshing", "Reading…")
              : t("notifications.inbox.refresh", "Refresh")}
          </button>
        </div>
      </header>

      {dropped > 0 ? (
        <p className={styles.note} role="status" data-dropped={dropped}>
          {dropped === 1
            ? t("notifications.inbox.droppedOne", "1 corrupt notification record was dropped while reading the store.")
            : t("notifications.inbox.droppedMany", "{{count}} corrupt notification records were dropped while reading the store.", { count: dropped })}
        </p>
      ) : null}

      {actionError ? (
        <p className={styles.actionError} role="alert">
          {actionError}
        </p>
      ) : null}

      <NotificationInboxToolbar
        filter={filter}
        search={search}
        unreadTotal={unreadTotal}
        entryCount={entries.length}
        busy={busy}
        searchInputRef={searchRef}
        onFilterChange={selectFilter}
        onSearchChange={(value) => {
          setSearch(value);
          setActiveIndex(0);
        }}
        onMarkAllRead={() => void mutate({ type: "mark-all-read" })}
        onClearAll={() => setConfirmClear(true)}
      />

      <NotificationInboxStates
        phase={phase}
        entryCount={entries.length}
        filteredCount={filtered.length}
        message={message}
        onRetry={() => void load()}
        onResetFilters={() => {
          setFilter("all");
          setSearch("");
          setActiveIndex(0);
        }}
      />

      {filtered.length > 0 && (phase === "ready" || entries.length > 0) ? (
        <ul
          className={styles.list}
          aria-label={t("notifications.list", "Notification list")}
          aria-busy={refreshing || busy || undefined}
          onKeyDown={handleListKeyDown}
        >
          {filtered.map((entry, index) => (
            <NotificationRow
              key={entry.id}
              entry={entry}
              active={index === activeIndex}
              layout={layout}
              link={deepLinkFor(entry)}
              buttonRef={(node) => {
                if (node) rowRefs.current.set(entry.id, node);
                else rowRefs.current.delete(entry.id);
              }}
              onFocus={() => setActiveIndex(index)}
              onActivate={activate}
              onToggleRead={toggleRead}
              onDismiss={dismiss}
            />
          ))}
        </ul>
      ) : null}

      {confirmClear ? (
        <ConfirmDialog
          title={t("notifications.inbox.clearConfirmTitle", "Clear all notifications?")}
          confirmLabel={t("notifications.inbox.clearConfirm", "Clear all")}
          cancelLabel={t("notifications.inbox.cancel", "Cancel")}
          tone="danger"
          busy={busy}
          onCancel={() => setConfirmClear(false)}
          onConfirm={() => void clearAll()}
        >
          <p>
            {t(
              "notifications.inbox.clearConfirmBody",
              "Dismiss all {{count}} notifications recorded on this machine? This can't be undone.",
              { count: entries.length },
            )}
          </p>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
