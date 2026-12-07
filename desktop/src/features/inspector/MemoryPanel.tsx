import { useTranslation } from "react-i18next";

import { InspectorEmpty } from "./InspectorEmpty";
import styles from "./Inspector.module.css";

interface MemoryPanelProps {
  onOpenTerminal(): void;
}

/**
 * Long-term memory surface — deliberately read-only *and* empty for now.
 *
 * There is no memory read path the desktop can honestly use today:
 * the generated app-server protocol (`generated/app-server.ts`) has no
 * `memory/*` method, and the only file reads (`file/list`, `file/read`)
 * are addressed by `threadId` (`FileListParams`/`FileReadParams`) with
 * no parameter naming a directory outside the thread's workspace.
 * Memory entries live outside any
 * workspace, at `~/.dirgha/memory/*.md` (see `src/context/memory.ts`,
 * behind the `dirgha memory` CLI), so widening the workspace file RPC
 * to reach the home directory would be a security hole, not a shortcut.
 *
 * So this tab says so and points at the CLI (via the Terminal tab)
 * instead of listing nothing as if no memories existed. When a
 * scoped `memory/list` + `memory/read` RPC lands, this panel can list
 * entries (name, updatedAt, description preview) and show one entry
 * read-only on selection.
 */
export function MemoryPanel({ onOpenTerminal }: MemoryPanelProps) {
  const { t } = useTranslation();

  return (
    <div className={styles.content}>
      <p className={styles.eyebrow}>
        {t("inspector.memory.eyebrow", "Long-term memory")}
      </p>
      <h2>{t("inspector.memory.title", "Memory")}</h2>
      <InspectorEmpty
        label={t(
          "inspector.memory.empty",
          "Memory is managed from the CLI: run `dirgha memory list` in a terminal. Entries live in ~/.dirgha/memory.",
        )}
        compact
      />
      <button
        className={styles.outlinedAction}
        type="button"
        onClick={onOpenTerminal}
      >
        {t("inspector.memory.openTerminal", "Open terminal")}
      </button>
      <p className={styles.note}>
        {t(
          "inspector.memory.note",
          "Desktop cannot read ~/.dirgha/memory yet, so this tab shows nothing rather than guessing. The CLI remains the source of truth.",
        )}
      </p>
    </div>
  );
}
