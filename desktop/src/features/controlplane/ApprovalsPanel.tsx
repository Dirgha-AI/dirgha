import { Inbox, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { nextListIndex } from "../../components/rovingTabs";
import type { ApprovalDecision, ApprovalRecord } from "./controlPlaneContract";
import type { ControlPlaneError } from "./controlPlaneClient";
import { formatRemaining, liveStatus, remainingSeconds } from "./approvalWindow";
import type { StreamState } from "./sseStream";
import { useNow } from "./useNow";
import { ApprovalDrawer } from "./ApprovalDrawer";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./ControlPlane.module.css";

interface ApprovalsPanelProps {
  approvals: ApprovalRecord[];
  offsetMs: number;
  loading: boolean;
  error: ControlPlaneError | null;
  deciding: Record<string, ApprovalDecision | undefined>;
  notices: Record<string, string | undefined>;
  stream: StreamState;
  onDecide(approvalId: string, decision: ApprovalDecision): void;
  onReload(): void;
}

function order(rows: ApprovalRecord[]): ApprovalRecord[] {
  const pending = rows
    .filter((row) => row.status === "pending")
    .sort((left, right) => left.expiresAt.localeCompare(right.expiresAt));
  const decided = rows
    .filter((row) => row.status !== "pending")
    .sort((left, right) =>
      (right.decidedAt ?? right.expiresAt).localeCompare(left.decidedAt ?? left.expiresAt),
    );
  return [...pending, ...decided];
}

export function ApprovalsPanel({
  approvals,
  offsetMs,
  loading,
  error,
  deciding,
  notices,
  stream,
  onDecide,
  onReload,
}: ApprovalsPanelProps) {
  const { t } = useTranslation();
  const rows = useMemo(() => order(approvals), [approvals]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = nextListIndex(event.key, index, rows.length);
    if (next === null) return;
    const target = rows[next];
    if (!target) return;
    event.preventDefault();
    setSelectedId(target.id);
    optionRefs.current[next]?.focus();
  };
  const anyPending = rows.some((row) => row.status === "pending");
  const now = useNow(250, anyPending || Boolean(selectedId));

  useEffect(() => {
    if (selectedId && rows.some((row) => row.id === selectedId)) return;
    const first = rows.find((row) => row.status === "pending") ?? rows[0] ?? null;
    setSelectedId(first?.id ?? null);
  }, [rows, selectedId]);

  const selected = rows.find((row) => row.id === selectedId) ?? null;

  if (loading && rows.length === 0) {
    return (
      <p className={styles.loading} role="status">
        {t("controlPlane.approvals.loading", "Reading the approval queue…")}
      </p>
    );
  }

  if (error && rows.length === 0) {
    return (
      <div className={styles.failure} role="alert">
        <h2>{t("controlPlane.approvals.unreachableTitle", "The approval queue is unavailable")}</h2>
        <p>{error.message}</p>
        <button className={page.secondaryButton} type="button" onClick={onReload}>
          <RefreshCw size={14} />
          {t("controlPlane.retry", "Try again")}
        </button>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className={styles.emptyState}>
        <Inbox size={22} strokeWidth={1.6} />
        <h2>{t("controlPlane.approvals.emptyTitle", "No approvals waiting")}</h2>
        <p>
          {t(
            "controlPlane.approvals.emptyBody",
            "An ESCALATE from the CLI or the gateway lands here the moment it is requested, and the 45-second window starts on the server's clock.",
          )}
        </p>
        {stream !== "live" ? (
          <p className={styles.dim}>
            {stream === "off"
              ? t("controlPlane.approvals.streamOff", "The live event stream is not connected.")
              : t("controlPlane.approvals.streamReconnecting", "The live event stream is reconnecting…")}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className={`${page.splitView} ${styles.split}`} data-pane="approvals">
      <div className={page.listPane} role="listbox" aria-label={t("controlPlane.approvals.list", "Approval queue")}>
        {rows.map((approval, index) => {
          const status = liveStatus(approval, now, offsetMs);
          const remaining = remainingSeconds(approval, now, offsetMs);
          return (
            <button
              key={approval.id}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              type="button"
              role="option"
              aria-selected={approval.id === selectedId}
              tabIndex={approval.id === selectedId ? 0 : -1}
              data-active={approval.id === selectedId}
              onClick={() => setSelectedId(approval.id)}
              onKeyDown={(event) => onOptionKeyDown(event, index)}
            >
              <span className={styles.listTop}>
                <strong>{approval.tool}</strong>
                <span className={styles.badge} data-tone={status}>
                  {status === "pending"
                    ? formatRemaining(remaining)
                    : t(`controlPlane.approval.${status}`, status)}
                </span>
              </span>
              <small>{approval.target}</small>
              <span className={styles.mono}>{approval.action}</span>
            </button>
          );
        })}
      </div>
      <div className={page.detailPane}>
        {selected ? (
          <ApprovalDrawer
            approval={selected}
            nowMs={now}
            offsetMs={offsetMs}
            deciding={deciding[selected.id] ?? null}
            notice={notices[selected.id] ?? null}
            onDecide={onDecide}
          />
        ) : (
          <p className={styles.dim}>
            {t("controlPlane.approvals.selectOne", "Select an approval to inspect it.")}
          </p>
        )}
      </div>
    </div>
  );
}
