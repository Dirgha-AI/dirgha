import { useTranslation } from "react-i18next";

import type { FileDiff } from "../../generated/app-server";
import { changeKey } from "./reviewModel";
import styles from "./HunkReview.module.css";

interface HunkWidgetProps {
  file: FileDiff;
  hunkIndex: number;
  busy: boolean;
  disabled: boolean;
  onAction(action: "accept" | "reject"): void;
  onFocus(): void;
}

/** Per-hunk review controls rendered into the diff widget gutter. */
export function HunkWidget({
  file,
  hunkIndex,
  busy,
  disabled,
  onAction,
  onFocus,
}: HunkWidgetProps) {
  const { t } = useTranslation();
  const hunk = file.hunks[hunkIndex];
  if (!hunk) return null;
  const range = `−${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines}`;
  const heading = hunk.heading ? ` ${hunk.heading}` : "";
  return (
    <div
      className={styles.hunkWidget}
      data-hunk-index={hunkIndex}
      data-hunk-widget={hunkIndex}
      data-hunk-key={changeKey(file.path, hunkIndex)}
      tabIndex={0}
      role="group"
      aria-label={t(
        "inspector.review.hunkLabel",
        "Hunk {{index}} ({{range}})",
        { index: hunkIndex + 1, range },
      )}
      onFocus={onFocus}
    >
      <span className={styles.hunkRange}>{`@@ ${range} @@${heading}`}</span>
      <div className={styles.hunkActions}>
        <button
          type="button"
          data-hunk-index={hunkIndex}
          data-hunk-action="accept"
          disabled={disabled || busy}
          aria-label={t(
            "inspector.review.acceptHunkLabel",
            "Accept hunk {{index}} ({{range}})",
            { index: hunkIndex + 1, range },
          )}
          onClick={(event) => {
            event.stopPropagation();
            onAction("accept");
          }}
        >
          {busy
            ? t("inspector.review.working", "Working…")
            : t("inspector.review.acceptHunk", "Accept hunk")}
        </button>
        <button
          type="button"
          data-hunk-index={hunkIndex}
          data-hunk-action="reject"
          disabled={disabled || busy}
          aria-label={t(
            "inspector.review.rejectHunkLabel",
            "Reject hunk {{index}} ({{range}})",
            { index: hunkIndex + 1, range },
          )}
          onClick={(event) => {
            event.stopPropagation();
            onAction("reject");
          }}
        >
          {busy
            ? t("inspector.review.working", "Working…")
            : t("inspector.review.rejectHunk", "Reject hunk")}
        </button>
      </div>
    </div>
  );
}
