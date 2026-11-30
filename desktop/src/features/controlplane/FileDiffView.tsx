import { FileDiff } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { diffLines, diffStats, type DiffRow } from "./fileDiff";
import styles from "./ControlPlane.module.css";

/** Below this the two columns stop being readable; the unified view takes over. */
const SIDE_BY_SIDE_MIN_WIDTH = 620;

/** A file this long is shown head-first; the rest is stated, not rendered. */
const MAX_RENDERED_ROWS = 400;

interface FileDiffViewProps {
  path: string;
  before: string;
  after: string;
}

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function SplitRow({ row }: { row: DiffRow }) {
  return (
    <div className={styles.splitRow}>
      <div className={styles.lineCell} data-kind={row.left ? (row.kind === "equal" ? "equal" : "left") : "blank"}>
        <span className={styles.lineNumber}>{row.left?.number ?? ""}</span>
        <code>{row.left?.text ?? ""}</code>
      </div>
      <div className={styles.lineCell} data-kind={row.right ? (row.kind === "equal" ? "equal" : "right") : "blank"}>
        <span className={styles.lineNumber}>{row.right?.number ?? ""}</span>
        <code>{row.right?.text ?? ""}</code>
      </div>
    </div>
  );
}

function UnifiedRows({ rows }: { rows: DiffRow[] }) {
  return (
    <div className={styles.unifiedBody}>
      {rows.map((row, index) => {
        if (row.kind === "equal") {
          return (
            <div key={index} className={styles.unifiedRow} data-kind="equal">
              <span className={styles.lineNumber}>{row.right.number}</span>
              <code>{row.right.text}</code>
            </div>
          );
        }
        if (row.kind === "change") {
          return (
            <div key={index}>
              <div className={styles.unifiedRow} data-kind="remove">
                <span className={styles.lineNumber}>{row.left.number}</span>
                <code>- {row.left.text}</code>
              </div>
              <div className={styles.unifiedRow} data-kind="add">
                <span className={styles.lineNumber}>{row.right.number}</span>
                <code>+ {row.right.text}</code>
              </div>
            </div>
          );
        }
        const line = row.kind === "remove" ? row.left : row.right;
        return (
          <div key={index} className={styles.unifiedRow} data-kind={row.kind}>
            <span className={styles.lineNumber}>{line.number}</span>
            <code>
              {row.kind === "remove" ? "- " : "+ "}
              {line.text}
            </code>
          </div>
        );
      })}
    </div>
  );
}

export function FileDiffView({ path, before, after }: FileDiffViewProps) {
  const { t } = useTranslation();
  const [container, width] = useWidth();
  const rows = useMemo(() => diffLines(before, after), [before, after]);
  const stats = useMemo(() => diffStats(rows), [rows]);
  const sideBySide = width >= SIDE_BY_SIDE_MIN_WIDTH;
  const rendered = rows.slice(0, MAX_RENDERED_ROWS);
  const hidden = rows.length - rendered.length;

  return (
    <section
      className={styles.diff}
      ref={container}
      data-mode={sideBySide ? "split" : "unified"}
      aria-label={t("controlPlane.diff.label", "File change")}
    >
      <header className={styles.diffHeader}>
        <span>
          <FileDiff size={13} />
          <code>{path}</code>
        </span>
        <span className={styles.diffStats}>
          <span data-kind="add">+{stats.added}</span>
          <span data-kind="remove">−{stats.removed}</span>
          <span className={styles.dim}>
            {sideBySide
              ? t("controlPlane.diff.sideBySide", "side by side")
              : t("controlPlane.diff.unified", "unified")}
          </span>
        </span>
      </header>
      {rows.length === 0 ? (
        <p className={styles.dim}>{t("controlPlane.diff.noChange", "No changed lines.")}</p>
      ) : sideBySide ? (
        <div className={styles.splitBody}>
          <div className={styles.splitLabels} aria-hidden="true">
            <span>{t("controlPlane.diff.before", "Before")}</span>
            <span>{t("controlPlane.diff.after", "After")}</span>
          </div>
          {rendered.map((row, index) => (
            <SplitRow key={index} row={row} />
          ))}
        </div>
      ) : (
        <UnifiedRows rows={rendered} />
      )}
      {hidden > 0 ? (
        <p className={styles.dim}>
          {t("controlPlane.diff.truncated", "{{count}} more rows are not rendered.", {
            count: hidden,
          })}
        </p>
      ) : null}
    </section>
  );
}
