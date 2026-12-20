/**
 * Inline ghost diff for a predicted next edit.
 *
 * Rendered as an overlay anchored near the predicted line. Accepting is
 * always explicit: Tab (handled by the editor wrapper) or the Accept button.
 */

import type { NextEditSuggestion } from "./types";
import styles from "./NextEdit.module.css";

export interface NextEditGhostProps {
  suggestion: NextEditSuggestion;
  latencyMs?: number | null;
  onAccept(): void;
  onDismiss(): void;
}

const LINE_HEIGHT_PX = 20;
const MAX_TOP_PX = 320;

function anchorTop(line: number): number {
  return Math.min(MAX_TOP_PX, Math.max(0, (line - 1) * LINE_HEIGHT_PX));
}

export function NextEditGhost({
  suggestion,
  latencyMs,
  onAccept,
  onDismiss,
}: NextEditGhostProps) {
  const { edit } = suggestion;
  return (
    <div
      className={styles.ghost}
      role="group"
      aria-label="Next edit suggestion"
      aria-live="polite"
      data-next-edit-ghost="true"
      data-next-edit-path={suggestion.path}
      data-next-edit-line={suggestion.line}
      data-next-edit-reason={suggestion.reason}
      style={{ top: `${anchorTop(suggestion.line)}px` }}
    >
      <p className={styles.hint} data-next-edit-hint="true">
        Next edit · {suggestion.path}:{suggestion.line}:{suggestion.column}
        {" · "}Tab to accept · Esc to dismiss
        {typeof latencyMs === "number" ? (
          <span className={styles.latency} data-next-edit-latency={latencyMs}>
            {" · "}
            {latencyMs} ms
          </span>
        ) : null}
      </p>
      <pre className={styles.diff}>
        {edit.oldText ? (
          <span
            className={styles.old}
            data-next-edit-old={`-${edit.oldText}`}
          >
            -{edit.oldText}
          </span>
        ) : null}
        <span className={styles.new} data-next-edit-new={`+${edit.newText}`}>
          +{edit.newText}
        </span>
      </pre>
      <div className={styles.actions}>
        <button type="button" onClick={onAccept}>
          Accept
        </button>
        <button type="button" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
