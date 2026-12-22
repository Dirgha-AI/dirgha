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
 * A reference (diff/context/audit/receipt) that can be long: show a short form,
 * expand on click, and offer a copy button. Absent is stated plainly, never
 * invented.
 */
function RefValue({ value, label }: { value: string | null | undefined; label: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!value) {
    return (
      <span className={styles.dim}>
        {t("controlPlane.approval.notRecorded", "not recorded")}
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        className={styles.hashLink}
        title={value}
        onClick={() => setOpen((current) => !current)}
      >
        {open ? value : shortHash(value, 16, 8)}
      </button>
      <CopyButton value={value} label={label} />
    </>
  );
}

/** True when the server sent at least one canonical UN4 field to render. */
function hasCanonicalFields(approval: ApprovalRecord): boolean {
  return Boolean(
    approval.kind ||
      approval.riskLevel ||
      approval.canonicalStatus ||
      approval.requester ||
      approval.resource ||
      approval.stepUp ||
      approval.auditRef ||
      approval.receiptRef ||
      approval.quorum ||
      (approval.votes && approval.votes.length > 0),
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

      {hasCanonicalFields(approval) ? (
        <>
          <section className={styles.block} aria-labelledby="cp-canonical-title">
            <h3 id="cp-canonical-title">
              {t("controlPlane.approval.canonical", "Canonical record")}
            </h3>
            <dl className={styles.facts}>
              <div>
                <dt>{t("controlPlane.approval.kind", "Kind")}</dt>
                <dd>
                  {approval.kind ? (
                    <code>{approval.kind}</code>
                  ) : (
                    <span className={styles.dim}>
                      {t("controlPlane.approval.notRecorded", "not recorded")}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.risk", "Risk")}</dt>
                <dd>
                  {approval.riskLevel ? (
                    <span className={styles.badge} data-tone="neutral">
                      {approval.riskLevel}
                    </span>
                  ) : (
                    <span className={styles.dim}>
                      {t("controlPlane.approval.notRecorded", "not recorded")}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.canonicalStatusLabel", "Canonical status")}</dt>
                <dd>
                  {approval.canonicalStatus ? (
                    <code>{approval.canonicalStatus}</code>
                  ) : (
                    <span className={styles.dim}>
                      {t("controlPlane.approval.notRecorded", "not recorded")}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.requester", "Requester")}</dt>
                <dd>
                  {approval.requester ? (
                    <span>
                      {approval.requester.label ?? approval.requester.id} ·{" "}
                      <code>{approval.requester.kind}</code>
                    </span>
                  ) : (
                    <span className={styles.dim}>
                      {t("controlPlane.approval.notRecorded", "not recorded")}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.resource", "Resource")}</dt>
                <dd>
                  {approval.resource ? (
                    <span>{approval.resource.summary}</span>
                  ) : (
                    <span className={styles.dim}>
                      {t("controlPlane.approval.notRecorded", "not recorded")}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.diffRef", "Diff")}</dt>
                <dd>
                  <RefValue
                    value={approval.resource?.diffRef}
                    label={t("controlPlane.approval.copyDiff", "Copy diff reference")}
                  />
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.contextRef", "Context")}</dt>
                <dd>
                  <RefValue
                    value={approval.resource?.contextRef}
                    label={t("controlPlane.approval.copyContext", "Copy context reference")}
                  />
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.stepUpLabel", "Step-up")}</dt>
                <dd>
                  {approval.stepUp ? (
                    approval.stepUp.required ? (
                      <span>
                        {t("controlPlane.approval.stepUpRequired", "Required")}
                        {approval.stepUp.methods.length > 0 ? (
                          <> · <code>{approval.stepUp.methods.join(", ")}</code></>
                        ) : null}
                      </span>
                    ) : (
                      <span className={styles.dim}>
                        {t("controlPlane.approval.stepUpNotRequired", "Not required")}
                      </span>
                    )
                  ) : (
                    <span className={styles.dim}>
                      {t("controlPlane.approval.notRecorded", "not recorded")}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.auditRef", "Audit entry")}</dt>
                <dd>
                  <RefValue
                    value={approval.auditRef}
                    label={t("controlPlane.approval.copyAudit", "Copy audit reference")}
                  />
                </dd>
              </div>
              <div>
                <dt>{t("controlPlane.approval.receiptRef", "Receipt")}</dt>
                <dd>
                  <RefValue
                    value={approval.receiptRef}
                    label={t("controlPlane.approval.copyReceipt", "Copy receipt reference")}
                  />
                </dd>
              </div>
              {approval.quorum ? (
                <div>
                  <dt>{t("controlPlane.approval.quorum", "Quorum")}</dt>
                  <dd>
                    <span>
                      {t(
                        "controlPlane.approval.quorumProgress",
                        "{{met}} of {{m}} approvals (set of {{n}})",
                        { met: approval.quorum.met, m: approval.quorum.m, n: approval.quorum.n },
                      )}
                    </span>
                    {approval.quorum.approvers.length > 0 ? (
                      <code>{approval.quorum.approvers.join(", ")}</code>
                    ) : null}
                  </dd>
                </div>
              ) : null}
            </dl>
          </section>

          {approval.votes && approval.votes.length > 0 ? (
            <section className={styles.block} aria-labelledby="cp-votes-title">
              <h3 id="cp-votes-title">{t("controlPlane.approval.votes", "Quorum votes")}</h3>
              <ul className={styles.voteList}>
                {approval.votes.map((vote, index) => (
                  <li key={`${vote.approverId}-${vote.votedAt}-${index}`}>
                    <span className={styles.mono}>{vote.approverId}</span>
                    <span className={styles.badge} data-tone={vote.decision === "approve" ? "approved" : "refused"}>
                      {vote.decision === "approve"
                        ? t("controlPlane.approval.voteApprove", "approve")
                        : t("controlPlane.approval.voteDeny", "deny")}
                    </span>
                    <span className={styles.dim}>{formatStamp(vote.votedAt)}</span>
                    {vote.note ? <span className={styles.dim}>{vote.note}</span> : null}
                    {vote.ticketVersion ? <code>{vote.ticketVersion}</code> : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}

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
