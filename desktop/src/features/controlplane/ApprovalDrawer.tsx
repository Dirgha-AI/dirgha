import { Check, Copy, ShieldAlert, TimerOff, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { ApprovalDecision, ApprovalRecord } from "./controlPlaneContract";
import { formatRemaining, liveStatus, remainingSeconds, windowProgress } from "./approvalWindow";
import { shortHash } from "./tracePresentation";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./ControlPlane.module.css";

interface ApprovalDrawerProps {
  approval: ApprovalRecord;
  nowMs: number;
  offsetMs: number;
  deciding: ApprovalDecision | null;
  notice: string | null;
  onDecide(approvalId: string, decision: ApprovalDecision): void;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={styles.copyButton}
      aria-label={label}
      title={label}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(value)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => setCopied(false));
      }}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
      {copied ? t("controlPlane.copied", "Copied") : null}
    </button>
  );
}

/**
 * The arguments exactly as the policy engine hashed them, bounded so a
 * 400-key payload cannot push the decision buttons off the screen.
 */
export function ArgumentBlock({ input }: { input: unknown }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  let serialized: string | null = null;
  try {
    const text = JSON.stringify(input, null, 2);
    serialized = text && text !== "{}" ? text : null;
  } catch {
    serialized = null;
  }
  if (!serialized) {
    return (
      <p className={styles.dim}>
        {t("controlPlane.approval.noArguments", "This request recorded no arguments.")}
      </p>
    );
  }
  const lines = serialized.split("\n").length;
  const overlong = lines > 22 || serialized.length > 1600;
  return (
    <div className={styles.arguments} data-expanded={expanded || !overlong}>
      <pre>{serialized}</pre>
      {overlong ? (
        <button
          type="button"
          className={styles.argumentToggle}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded
            ? t("controlPlane.arguments.collapse", "Collapse")
            : t("controlPlane.arguments.expand", "Show all {{lines}} lines", { lines })}
        </button>
      ) : null}
    </div>
  );
}

export function ApprovalDrawer({
  approval,
  nowMs,
  offsetMs,
  deciding,
  notice,
  onDecide,
}: ApprovalDrawerProps) {
  const { t } = useTranslation();
  const status = liveStatus(approval, nowMs, offsetMs);
  const remaining = remainingSeconds(approval, nowMs, offsetMs);
  const progress = windowProgress(approval.ttlSeconds, remaining);
  const [digestOpen, setDigestOpen] = useState(false);
  const urgent = status === "pending" && remaining <= 10;

  return (
    <article className={styles.drawer} aria-labelledby="cp-approval-title">
      <header className={styles.drawerHeader}>
        <div>
          <p className={page.eyebrow}>
            {t("controlPlane.approval.eyebrow", "S2 approval · fail-closed")}
          </p>
          <h2 id="cp-approval-title">
            {approval.tool}
            <span className={styles.badge} data-tone={status}>
              {status === "pending"
                ? t("controlPlane.approval.pending", "Pending")
                : status === "approved"
                  ? t("controlPlane.approval.approved", "Approved")
                  : status === "refused"
                    ? t("controlPlane.approval.refused", "Refused")
                    : t("controlPlane.approval.expired", "Expired")}
            </span>
          </h2>
          <p className={styles.dim}>
            {approval.action} · <code>{approval.target}</code>
          </p>
        </div>
        <div className={styles.countdown} data-tone={urgent ? "urgent" : status}>
          <span className={styles.countdownValue}>
            {status === "pending"
              ? formatRemaining(remaining)
              : status === "expired"
                ? t("controlPlane.approval.closed", "Closed")
                : t("controlPlane.approval.decided", "Decided")}
          </span>
          <span className={styles.countdownLabel}>
            {t("controlPlane.approval.ofWindow", "of {{ttl}}s window", { ttl: approval.ttlSeconds })}
          </span>
          <span className={styles.countdownTrack} aria-hidden="true">
            <span style={{ width: `${Math.round(progress * 100)}%` }} />
          </span>
        </div>
      </header>

      <dl className={styles.facts}>
        <div>
          <dt>{t("controlPlane.approval.rule", "Rule")}</dt>
          <dd>{approval.ruleId ?? t("controlPlane.approval.noRule", "not attributed")}</dd>
        </div>
        <div>
          <dt>{t("controlPlane.approval.requested", "Requested")}</dt>
          <dd>{formatStamp(approval.requestedAt)}</dd>
        </div>
        <div>
          <dt>{t("controlPlane.approval.expires", "Expires")}</dt>
          <dd>{formatStamp(approval.expiresAt)}</dd>
        </div>
        <div>
          <dt>{t("controlPlane.approval.hostDigest", "Host digest")}</dt>
          <dd>
            <button
              type="button"
              className={styles.hashLink}
              onClick={() => setDigestOpen((current) => !current)}
              title={approval.hostDigest}
            >
              {digestOpen ? approval.hostDigest : shortHash(approval.hostDigest, 20, 8)}
            </button>
            <CopyButton
              value={approval.hostDigest}
              label={t("controlPlane.approval.copyDigest", "Copy host digest")}
            />
          </dd>
        </div>
        <div>
          <dt>{t("controlPlane.approval.id", "Approval")}</dt>
          <dd>
            <code>{approval.id}</code>
          </dd>
        </div>
      </dl>

      <section className={styles.block} aria-labelledby="cp-arguments-title">
        <h3 id="cp-arguments-title">{t("controlPlane.approval.arguments", "Arguments")}</h3>
        <ArgumentBlock input={approval.input} />
      </section>

      {status === "pending" ? (
        <div className={styles.decideRow}>
          <button
            type="button"
            className={page.primaryButton}
            disabled={Boolean(deciding)}
            onClick={() => onDecide(approval.id, "approve")}
          >
            <Check size={14} />
            {deciding === "approve"
              ? t("controlPlane.approval.approving", "Signing approval…")
              : t("controlPlane.approval.approve", "Approve once")}
          </button>
          <button
            type="button"
            className={styles.dangerButton}
            disabled={Boolean(deciding)}
            onClick={() => onDecide(approval.id, "refuse")}
          >
            <X size={14} />
            {deciding === "refuse"
              ? t("controlPlane.approval.refusing", "Recording refusal…")
              : t("controlPlane.approval.refuse", "Refuse")}
          </button>
          <span className={styles.dim}>
            {t(
              "controlPlane.approval.failClosed",
              "No decision inside the window is a refusal. A decision is Ed25519-signed over this exact action.",
            )}
          </span>
        </div>
      ) : (
        <p className={styles.statement} data-tone={status}>
          {status === "expired" ? <TimerOff size={14} /> : <ShieldAlert size={14} />}
          {status === "expired"
            ? t(
                "controlPlane.approval.expiredStatement",
                "The 45-second window closed. The control plane refuses a late decision with 410, so this request cannot be approved from here.",
              )
            : status === "approved"
              ? t(
                  "controlPlane.approval.approvedStatement",
                  "Approved at {{time}} by {{who}}. The decision ticket is signed over the action hash above.",
                  { time: formatStamp(approval.decidedAt), who: approval.decidedBy ?? "an approver" },
                )
              : t(
                  "controlPlane.approval.refusedStatement",
                  "Refused at {{time}} by {{who}}.",
                  { time: formatStamp(approval.decidedAt), who: approval.decidedBy ?? "an approver" },
                )}
        </p>
      )}

      {notice ? (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      ) : null}

      {approval.decisionSignature ? (
        <section className={styles.block}>
          <h3>{t("controlPlane.approval.signature", "Decision signature")}</h3>
          <pre className={styles.signature}>{approval.decisionSignature}</pre>
        </section>
      ) : null}
    </article>
  );
}

function formatStamp(value: string | null): string {
  if (!value) return "—";
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Date(parsed).toLocaleString();
}
