import { useTranslation } from "react-i18next";

import type { Thread, ThreadStatus } from "../../generated/app-server";
import {
  flattenSubagentTree,
  subagentTree,
  type SubagentNode,
} from "./subagentTree.logic";
import styles from "./SubagentTree.module.css";

interface SubagentTreeProps {
  threads: readonly Thread[];
  /** The Session whose children (and grandchildren) are shown. */
  parentId: string;
  onOpenThread(threadId: string): void;
}

const STATUS_LABEL: Record<ThreadStatus, { key: string; fallback: string }> = {
  running: { key: "thread.subagents.status.running", fallback: "Running" },
  waiting: { key: "thread.subagents.status.waiting", fallback: "Waiting" },
  failed: { key: "thread.subagents.status.failed", fallback: "Failed" },
  idle: { key: "thread.subagents.status.idle", fallback: "Idle" },
  archived: { key: "thread.subagents.status.archived", fallback: "Archived" },
};

export function SubagentTree({
  threads,
  parentId,
  onOpenThread,
}: SubagentTreeProps) {
  const { t } = useTranslation();
  const nodes = subagentTree(threads, parentId);
  if (nodes.length === 0) return null;
  const total = flattenSubagentTree(nodes).length;

  const renderNode = (node: SubagentNode) => {
    const label = STATUS_LABEL[node.thread.status] ?? STATUS_LABEL.idle;
    return (
      <li key={node.thread.id}>
        <button
          className={styles.row}
          type="button"
          onClick={() => onOpenThread(node.thread.id)}
        >
          <span className={styles.title}>{node.thread.title}</span>
          <span className={styles.status} data-status={node.thread.status}>
            {t(label.key, label.fallback)}
          </span>
        </button>
        {node.children.length > 0 ? (
          <ul className={styles.children}>
            {node.children.map(renderNode)}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <section className={styles.tree} aria-label={t("thread.subagents.title", "Subagents")}>
      <header className={styles.header}>
        <span>{t("thread.subagents.heading", "Subagents")}</span>
        <small className={styles.count}>
          {t("thread.subagents.count", "{{count}} child Sessions", {
            count: total,
          })}
        </small>
      </header>
      <ul className={styles.list}>{nodes.map(renderNode)}</ul>
    </section>
  );
}
