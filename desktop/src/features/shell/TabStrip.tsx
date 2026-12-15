import { Plus } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import type { Thread } from "../../generated/app-server";
import styles from "./TabStrip.module.css";

interface TabStripProps {
  threads: readonly Thread[];
  selectedThreadId: string | null;
  busy: boolean;
  onSelectThread(threadId: string): void;
  onCreateThread?(): void;
}

/**
 * The Capy-style tab strip over the thread pane (T-235): one tab per Session
 * of the open project, newest first (the sidebar's order), each carrying the
 * same status dot SessionRow paints — the tab is chrome, the dot is the
 * Session's live state. Renders nothing when the project has no Sessions.
 */
export function TabStrip({
  threads,
  selectedThreadId,
  busy,
  onSelectThread,
  onCreateThread,
}: TabStripProps) {
  const { t } = useTranslation();
  const visible = useMemo(
    () =>
      [...threads]
        .filter((thread) => !thread.archivedAt)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
    [threads],
  );
  if (visible.length === 0) return null;

  return (
    <div
      className={styles.strip}
      role="tablist"
      aria-label={t("shell.tabs.label", "Open Sessions")}
      aria-busy={busy}
    >
      <div className={styles.tabs}>
        {visible.map((thread) => {
          const active = thread.id === selectedThreadId;
          return (
            <button
              key={thread.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-active={active || undefined}
              className={styles.tab}
              title={`${thread.title}\n${thread.workspacePath}`}
              disabled={busy}
              onClick={() => onSelectThread(thread.id)}
            >
              <span
                className={styles.dot}
                data-status={thread.status}
                aria-label={t(
                  `session.status.${thread.status}`,
                  thread.status,
                )}
              />
              <span className={styles.title}>{thread.title}</span>
            </button>
          );
        })}
      </div>
      {onCreateThread ? (
        <button
          type="button"
          className={styles.newTab}
          onClick={onCreateThread}
          disabled={busy}
          aria-label={t("shell.tabs.newTab", "New tab")}
          title={t("shell.tabs.newSession", "New Session")}
        >
          <Plus size={14} />
        </button>
      ) : null}
    </div>
  );
}
