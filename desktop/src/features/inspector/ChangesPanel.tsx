import { useTranslation } from "react-i18next";

import { gitErrorText } from "../../app/errorText";
import type { Thread } from "../../generated/app-server";
import { confirmAction } from "../../platform/confirmAction";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { HunkReview } from "./HunkReview";
import { InspectorEmpty } from "./InspectorEmpty";
import styles from "./Inspector.module.css";

interface ChangesPanelProps {
  thread: Thread | null;
  trusted: boolean;
  hasActiveTurn: boolean;
  workbench: CodeWorkbenchController;
  onOpenFile(path: string): void;
}

export function ChangesPanel({
  thread,
  trusted,
  hasActiveTurn,
  workbench,
  onOpenFile,
}: ChangesPanelProps) {
  const { t } = useTranslation();
  const cleanWorktree = async () => {
    const dirty = Boolean(workbench.git?.entries.length);
    if (
      dirty &&
      !(await confirmAction(
        t(
          "inspector.changes.cleanConfirm",
          "This worktree has uncommitted changes. Permanently remove it and discard them?",
        ),
        {
          confirmLabel: t("inspector.changes.removeWorktree", "Remove worktree"),
        },
      ))
    ) {
      return;
    }
    await workbench.resolveWorktree("clean", dirty);
  };

  const discardFile = async (path: string, revision: string) => {
    const file = workbench.diffs.find(
      (candidate) => candidate.path === path && candidate.revision === revision,
    );
    if (
      !file ||
      !(await confirmAction(
        t(
          "inspector.changes.discardConfirm",
          "Discard every staged and unstaged change to {{path}}? This cannot be undone.",
          { path },
        ),
        {
          confirmLabel: t("inspector.changes.discardChanges", "Discard changes"),
        },
      ))
    ) {
      return;
    }
    await workbench.discardChange(file);
  };

  return (
    <div className={styles.content}>
      <div className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>
            {t("inspector.changes.eyebrow", "Git workspace")}
          </p>
          <h2>
            {workbench.git?.branch ??
              t("inspector.changes.noBranch", "No Git branch")}
          </h2>
        </div>
        <button type="button" onClick={() => void workbench.refresh()}>
          {t("inspector.changes.refresh", "Refresh")}
        </button>
      </div>

      {thread?.worktreePath ? (
        <div className={styles.worktreeControl}>
          <strong>{t("inspector.changes.isolated", "Isolated worktree")}</strong>
          <span>{thread.worktreePath}</span>
          <div>
            <button
              type="button"
              disabled={!trusted || hasActiveTurn || workbench.loading}
              onClick={() => void workbench.resolveWorktree("keep")}
            >
              {t("inspector.changes.keepWorktree", "Keep worktree")}
            </button>
            <button
              type="button"
              disabled={!trusted || hasActiveTurn || workbench.loading}
              onClick={() => void cleanWorktree()}
            >
              {t("inspector.changes.cleanWorktree", "Clean worktree")}
            </button>
          </div>
        </div>
      ) : (
        <button
          className={styles.outlinedAction}
          type="button"
          onClick={() => void workbench.createWorktree()}
          disabled={
            !trusted || hasActiveTurn || !workbench.git || workbench.loading
          }
        >
          {t("inspector.changes.isolate", "Isolate this Session in a worktree")}
        </button>
      )}

      {workbench.gitError ? (
        <InspectorEmpty label={gitErrorText(workbench.gitError, t)} compact />
      ) : workbench.diffs.length ? (
        <HunkReview
          thread={thread}
          trusted={trusted}
          hasActiveTurn={hasActiveTurn}
          workbench={workbench}
          onOpenFile={onOpenFile}
          onDiscardFile={discardFile}
        />
      ) : (
        <InspectorEmpty
          label={t("inspector.changes.clean", "Working tree is clean.")}
          compact
        />
      )}
      {hasActiveTurn ? (
        <p className={styles.note}>
          {t(
            "inspector.changes.locked",
            "File changes and worktree operations are locked while a Turn is active.",
          )}
        </p>
      ) : null}
    </div>
  );
}
