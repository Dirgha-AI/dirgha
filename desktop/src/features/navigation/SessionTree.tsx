import { ChevronRight } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";

import type { Thread } from "../../generated/app-server";
import { SessionRow } from "./SessionRow";
import {
  buildSessionForest,
  flattenSessionForest,
  moveSessionFocus,
  parentSessionRowId,
  selectVisibleRoots,
  sessionTreeIndent,
  statusTone,
  type SessionStatusTone,
} from "./sessionTree.logic";
import {
  collapseSessionBranch,
  expandSessionBranch,
  markSessionSeen,
  toggleSessionBranch,
  useSessionTreeState,
} from "./sessionTreeStore";
import styles from "./SessionTree.module.css";

const DEFAULT_INDENT_WIDTH = 360;

const STATUS_FALLBACKS: Record<SessionStatusTone, string> = {
  running: "Running",
  idle: "Idle",
  error: "Failed",
  waiting: "Waiting",
  archived: "Archived",
};

export interface SessionTreeProps {
  /** The element the project disclosure's `aria-controls` points at. */
  id?: string;
  threads: Thread[];
  selectedThreadId: string | null;
  busy: boolean;
  /** Sidebar search text; the tree keeps ancestors of a matching Session. */
  query?: string;
  /** Sidebar width, used only to cap indentation on narrow windows. */
  width?: number;
  /** Roots shown before "Show more"; omit to show every root. */
  previewLimit?: number;
  onSelectThread(threadId: string): void;
  onRenameThread(threadId: string, title: string): Promise<void>;
  onArchiveThread(threadId: string): Promise<void>;
  onDeleteThread(threadId: string): Promise<void>;
  onOpenInNewWindow?(threadId: string): void;
  openInNewWindowReason?: string | null;
}

/**
 * Parent Sessions with collapsible children, status badges and an unread
 * mark, driven from the flat `Thread` list the app server returns.
 *
 * Keyboard: Up/Down move the focused row, Home/End jump, Right opens a
 * branch, Left closes it (or goes to the parent row), Enter opens the
 * Session. Collapsed branches persist across restarts.
 */
export function SessionTree({
  id,
  threads,
  selectedThreadId,
  busy,
  query: queryText,
  width = DEFAULT_INDENT_WIDTH,
  previewLimit,
  onSelectThread,
  onRenameThread,
  onArchiveThread,
  onDeleteThread,
  onOpenInNewWindow,
  openInNewWindowReason,
}: SessionTreeProps) {
  const { t } = useTranslation();
  const state = useSessionTreeState();
  const collapsed = useMemo(
    () => new Set<string>(state.collapsed),
    [state.collapsed],
  );
  const forest = useMemo(() => buildSessionForest(threads), [threads]);
  const query = (queryText ?? "").trim().toLocaleLowerCase();
  const rows = useMemo(
    () =>
      flattenSessionForest(forest, {
        collapsed,
        query,
        seenAt: state.seen,
      }),
    [collapsed, forest, query, state.seen],
  );
  const rootIds = useMemo(
    () => forest.map((node) => node.thread.id),
    [forest],
  );
  const selectedRootId = useMemo(
    () =>
      rows.find((row) => row.thread.id === selectedThreadId)?.rootId ?? null,
    [rows, selectedThreadId],
  );
  const [showAll, setShowAll] = useState(false);
  const searching = query.length > 0;
  const visibleRoots = useMemo(
    () =>
      selectVisibleRoots(
        rootIds,
        searching || showAll || !previewLimit
          ? Number.POSITIVE_INFINITY
          : previewLimit,
        selectedRootId,
      ),
    [previewLimit, rootIds, searching, selectedRootId, showAll],
  );
  const visibleRows = useMemo(() => {
    const keep = new Set(visibleRoots.roots);
    return rows.filter((row) => keep.has(row.rootId));
  }, [rows, visibleRoots.roots]);

  const [focusId, setFocusId] = useState<string | null>(null);
  const focusTarget =
    (focusId && visibleRows.some((row) => row.thread.id === focusId)
      ? focusId
      : null) ??
    (selectedThreadId &&
    visibleRows.some((row) => row.thread.id === selectedThreadId)
      ? selectedThreadId
      : null) ??
    visibleRows[0]?.thread.id ??
    null;
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  const focusRow = useCallback((threadId: string) => {
    setFocusId(threadId);
    rowRefs.current.get(threadId)?.focus();
  }, []);

  // Opening a Session is the visit that clears its unread mark. A running
  // Session that finishes while selected is marked again, because the reader
  // is looking at the result.
  const selectedUpdatedAt = selectedThreadId
    ? rows.find((row) => row.thread.id === selectedThreadId)?.thread.updatedAt
    : undefined;
  useEffect(() => {
    if (selectedThreadId && selectedUpdatedAt) {
      markSessionSeen(selectedThreadId, selectedUpdatedAt);
    }
  }, [selectedThreadId, selectedUpdatedAt]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
    const item = target.closest<HTMLElement>('[role="treeitem"]');
    const currentId = item?.dataset.threadId ?? focusTarget;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const next = moveSessionFocus(
        visibleRows,
        currentId,
        event.key === "ArrowDown" ? 1 : -1,
      );
      if (next) {
        event.preventDefault();
        focusRow(next);
      }
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      const next =
        event.key === "Home"
          ? visibleRows[0]?.thread.id
          : visibleRows[visibleRows.length - 1]?.thread.id;
      if (next) {
        event.preventDefault();
        focusRow(next);
      }
      return;
    }
    const row = visibleRows.find((entry) => entry.thread.id === currentId);
    if (!row) return;
    if (event.key === "ArrowRight") {
      if (row.hasChildren && !row.expanded) {
        event.preventDefault();
        expandSessionBranch(row.thread.id);
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (row.hasChildren && row.expanded) {
        collapseSessionBranch(row.thread.id);
        return;
      }
      const parentId = parentSessionRowId(visibleRows, row.thread.id);
      if (parentId) focusRow(parentId);
      return;
    }
    if (event.key === "Enter" && target === item) {
      event.preventDefault();
      onSelectThread(row.thread.id);
    }
  };

  if (rows.length === 0) {
    return (
      <p className={styles.empty} id={id}>
        {searching
          ? t("sidebar.noResults", "No matching Sessions")
          : t("sidebar.noSessions", "No Sessions")}
      </p>
    );
  }

  return (
    <div className={styles.wrap}>
      <div
        id={id}
        className={styles.tree}
        role="tree"
        aria-label={t("sidebar.sessionTree", "Sessions by lineage")}
        onKeyDown={handleKeyDown}
      >
        {visibleRows.map((row) => {
          const tone = statusTone(row.thread.status);
          const badgeLabel =
            tone === "archived"
              ? null
              : t(
                  `session.status.${row.thread.status}`,
                  STATUS_FALLBACKS[tone],
                );
          return (
            <div
              key={row.thread.id}
              className={styles.row}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-selected={row.thread.id === selectedThreadId}
              aria-expanded={row.hasChildren ? row.expanded : undefined}
              tabIndex={row.thread.id === focusTarget ? 0 : -1}
              data-thread-id={row.thread.id}
              data-depth={row.depth}
              data-detached={row.detached || undefined}
              data-unread={row.unread || undefined}
              style={{
                paddingInlineStart: `${sessionTreeIndent(row.depth, width)}px`,
              }}
              ref={(element) => {
                if (element) rowRefs.current.set(row.thread.id, element);
                else rowRefs.current.delete(row.thread.id);
              }}
              onFocus={(event) => {
                // Session buttons are intentional descendant Tab stops. Their
                // bubbled focus must not move the tree's roving entry stop
                // before native forward navigation can reach the row itself.
                if (event.target === event.currentTarget) {
                  setFocusId(row.thread.id);
                }
              }}
            >
              {row.hasChildren ? (
                <button
                  type="button"
                  className={styles.disclosure}
                  data-expanded={row.expanded}
                  aria-expanded={row.expanded}
                  aria-label={
                    row.expanded
                      ? t(
                          "sidebar.collapseChildren",
                          "Collapse child Sessions of {{title}}",
                          { title: row.thread.title },
                        )
                      : t(
                          "sidebar.expandChildren",
                          "Expand child Sessions of {{title}}",
                          { title: row.thread.title },
                        )
                  }
                  onClick={() => toggleSessionBranch(row.thread.id)}
                >
                  <ChevronRight size={12} aria-hidden="true" />
                </button>
              ) : (
                <span className={styles.disclosureSpacer} aria-hidden="true" />
              )}
              <SessionRow
                thread={row.thread}
                active={row.thread.id === selectedThreadId}
                busy={busy}
                unread={row.unread}
                badge={badgeLabel ? { label: badgeLabel, tone } : null}
                onSelect={onSelectThread}
                onRename={onRenameThread}
                onArchive={onArchiveThread}
                onDelete={onDeleteThread}
                onOpenInNewWindow={onOpenInNewWindow}
                openInNewWindowReason={openInNewWindowReason}
              />
            </div>
          );
        })}
      </div>
      {!searching && previewLimit && (visibleRoots.hiddenCount > 0 || showAll) ? (
        <button
          type="button"
          className={styles.showMore}
          onClick={() => setShowAll((current) => !current)}
        >
          {showAll
            ? t("sidebar.showLess", "Show less")
            : t("sidebar.showMoreRoots", "Show {{count}} more Sessions", {
                count: visibleRoots.hiddenCount,
              })}
        </button>
      ) : null}
    </div>
  );
}
