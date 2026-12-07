import { useTranslation } from "react-i18next";

import type { Item, Turn } from "../../generated/app-server";
import { formatBound, stepGovernance } from "../governance/verdict";
import { ReceiptBadge, VerdictBadge } from "../governance/VerdictBadge";
import {
  formatTimestamp,
  itemStatusText,
  presentItem,
} from "../execution/itemPresentation";
import { readableCommand } from "../thread/sessionFolder";
import { InspectorEmpty } from "./InspectorEmpty";
import styles from "./Inspector.module.css";

interface TracePanelProps {
  /** The item selected in the thread, if any; the trace follows its turn. */
  selected: Item | null;
  items: Item[];
  turns: Turn[];
  /** The Session's folder, left out of a leading `cd` in a step's summary. */
  folder: string | null;
  onSelectItem(itemId: string): void;
}

/**
 * This session's own steps for one turn, in the order they ran.
 *
 * This is not the control-plane trace ledger: `TracesPanel`/`TraceDrawer`
 * read signed bundles through a `ControlPlaneClient` and a control-plane
 * workspace id, neither of which the Inspector receives, and an `Item` is
 * not a signed `TraceRecord`. So this panel shows only what the thread
 * already carries — the turn's items, each gated step's recorded verdict
 * and receipt — and says so, rather than inventing a bundle.
 */
export function TracePanel({
  selected,
  items,
  turns,
  folder,
  onSelectItem,
}: TracePanelProps) {
  const { t } = useTranslation();
  const latestTurn =
    [...turns].sort((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const turnId = selected?.turnId ?? latestTurn?.id ?? null;
  const turn = turns.find((candidate) => candidate.id === turnId) ?? null;
  const entries = items
    .filter((item) => item.turnId === turnId)
    .sort((left, right) => left.ordinal - right.ordinal);

  return (
    <div className={styles.content}>
      <p className={styles.eyebrow}>
        {selected
          ? t("inspector.trace.eyebrowSelected", "Selected item's turn")
          : t("inspector.trace.eyebrowLatest", "Latest turn")}
      </p>
      <h2>{t("inspector.trace.title", "Trace")}</h2>
      {turn ? (
        <dl className={styles.metadata}>
          <div>
            <dt>{t("inspector.details.turn", "Turn")}</dt>
            <dd>{turn.id}</dd>
          </div>
          <div>
            <dt>{t("inspector.details.status", "Status")}</dt>
            <dd>{turn.status}</dd>
          </div>
          <div>
            <dt>{t("inspector.trace.steps", "Steps")}</dt>
            <dd>{entries.length}</dd>
          </div>
        </dl>
      ) : null}
      {entries.length ? (
        <ol className={styles.traceList}>
          {entries.map((item) => {
            const presentation = presentItem(item, t);
            const governance = stepGovernance(item);
            const itemBound = governance?.verdict?.bound
              ? formatBound(governance.verdict.bound)
              : null;
            return (
              <li key={item.id}>
                <button
                  className={styles.traceEntry}
                  type="button"
                  data-selected={item.id === selected?.id || undefined}
                  aria-current={item.id === selected?.id ? "true" : undefined}
                  onClick={() => onSelectItem(item.id)}
                >
                  <span className={styles.traceEntryTop}>
                    <strong>{presentation.label}</strong>
                    <span className={styles.traceMeta}>
                      {presentation.stage} · {itemStatusText(item.status, t)} ·{" "}
                      {formatTimestamp(item.createdAt)}
                    </span>
                  </span>
                  <span className={styles.traceSummary}>
                    {readableCommand(item.summary, folder)}
                  </span>
                  {governance ? (
                    <span className={styles.traceGovernance}>
                      {governance.verdict ? (
                        <VerdictBadge verdict={governance.verdict} />
                      ) : (
                        t(
                          "inspector.details.verdictUnrecorded",
                          "not recorded for this step",
                        )
                      )}
                      <ReceiptBadge receipt={governance.receipt} />
                      {governance.verdict?.reason ? (
                        <span className={styles.traceReason}>
                          {governance.verdict.reason}
                        </span>
                      ) : null}
                      {itemBound ? (
                        <span className={styles.traceReason}>{itemBound}</span>
                      ) : null}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ol>
      ) : (
        <InspectorEmpty
          label={
            turnId
              ? t("inspector.trace.emptyNoSteps", "This turn has no steps yet.")
              : t(
                  "inspector.trace.emptyNoTurn",
                  "No trace yet for this session. Run a turn and its steps will appear here.",
                )
          }
          compact
        />
      )}
      <p className={styles.note}>
        {t(
          "inspector.trace.signedNote",
          "These are this session's own steps. Signed trace bundles stay in Control Plane → Traces.",
        )}
      </p>
    </div>
  );
}
