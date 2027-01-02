import {
  FilePenLine,
  Globe2,
  ShieldAlert,
  TerminalSquare,
  Wrench,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import type { Approval, ApprovalDecision } from "../../generated/app-server";
import { formatRemaining, remainingSeconds } from "../controlplane/approvalWindow";
import { useNow } from "../controlplane/useNow";
import type { PlanGateDecision } from "../plan/planReview.logic";
import { readKernelGate } from "../governance/verdict";
import { approvalCategoryLabel } from "./itemPresentation";
import { approvalState, canRespond } from "./approvalState";
import styles from "./ApprovalCard.module.css";

interface ApprovalCardProps {
  /** Actions are exposed only while the protocol status is pending. */
  approval: Approval;
  busy: boolean;
  onRespond(approvalId: string, decision: ApprovalDecision): void;
  /**
   * Plan-mode gate for this approval's tool call. When it is not an allow,
   * only a deny can be sent: an unapproved plan can never authorize a write.
   */
  planGate?: PlanGateDecision | null;
  /** Kernel gate verdict from `gate/check`, or its kernel_unavailable error. */
  kernelGate?: unknown;
}

function kernelGateLabel(
  decision: "allow" | "deny" | "escalate" | "kernel_unavailable",
  t: (key: string, defaultValue: string) => string,
): string {
  switch (decision) {
    case "allow":
      return t("approval.kernelGate.allow", "Kernel gate: allow");
    case "deny":
      return t("approval.kernelGate.deny", "Kernel gate: deny");
    case "escalate":
      return t("approval.kernelGate.escalate", "Kernel gate: escalate");
    default:
      return t(
        "approval.kernelGate.unavailable",
        "Kernel gate unavailable (kernel_unavailable)",
      );
  }
}

function requestDetail(approval: Approval, t: (key: string, defaultValue: string, options?: Record<string, string>) => string): string {
  const tool = approval.request.toolName;
  const reason = approval.request.reason;
  if (typeof reason === "string" && reason) return reason;
  if (typeof tool === "string" && tool) return t("approval.allowContinue", "Allow {{tool}} to continue?", { tool });
  return t("approval.reviewOperation", "Review this operation before the agent continues.");
}

// What "always allow" covers ("`git status …`", "edits in this workspace"),
// computed by the service so every client names the same scope.
function sessionLabel(approval: Approval, t: (key: string, defaultValue: string, options?: Record<string, string>) => string): string {
  const scope = approval.request.sessionScope;
  const target =
    typeof scope === "object" && scope !== null && !Array.isArray(scope) ? scope.target : undefined;
  if (typeof target === "string" && target) {
    return t("approval.allowSessionScope", "Always allow {{target}} this Session", { target });
  }
  return t("approval.allowSession", "Allow for Session");
}

function requestTool(approval: Approval, t: (key: string, defaultValue: string) => string): string {
  const tool = approval.request.toolName;
  return typeof tool === "string" && tool.trim() ? tool : t("approval.sensitiveOperation", "Sensitive operation");
}

function requestArguments(approval: Approval, full: boolean): string | null {
  const argumentsValue = approval.request.arguments;
  if (
    typeof argumentsValue !== "object" ||
    argumentsValue === null ||
    Array.isArray(argumentsValue)
  ) {
    return null;
  }
  const serialized = JSON.stringify(argumentsValue, null, 2);
  if (!serialized || serialized === "{}") return null;
  return !full && serialized.length > 4000
    ? `${serialized.slice(0, 4000)}\n… truncated`
    : serialized;
}

function CategoryIcon({ category }: { category: Approval["category"] }) {
  const props = { size: 14, strokeWidth: 1.8 };
  switch (category) {
    case "command":
      return <TerminalSquare {...props} />;
    case "file_write":
      return <FilePenLine {...props} />;
    case "network":
      return <Globe2 {...props} />;
    case "destructive":
      return <ShieldAlert {...props} />;
    default:
      return <Wrench {...props} />;
  }
}

function outcomeLabel(
  status: ReturnType<typeof approvalState>["status"],
  t: (key: string, defaultValue: string) => string,
): string {
  switch (status) {
    case "pending":
      return t("approval.pending", "Waiting for approval");
    case "approved_once":
      return t("approval.approvedOnce", "Allowed once");
    case "approved_session":
      return t("approval.approvedSession", "Allowed for this Session");
    case "denied":
      return t("approval.denied", "Denied");
    case "cancelled":
      return t("approval.cancelled", "Cancelled");
    case "expired":
      return t("approval.expired", "Expired");
    default:
      return t("approval.unknown", "Approval status unavailable; no action is allowed.");
  }
}

export function ApprovalCard({
  approval,
  busy,
  onRespond,
  planGate = null,
  kernelGate = null,
}: ApprovalCardProps) {
  const { t } = useTranslation();
  const inlineArguments =
    approval.category === "network" || approval.category === "destructive";
  const argumentsPreview = requestArguments(approval, inlineArguments);
  const state = approvalState(approval.status);
  const expiresAt = approval.request.expiresAt;
  const hasExpiry = typeof expiresAt === "string" && expiresAt.length > 0;
  const validExpiry = hasExpiry && Number.isFinite(Date.parse(expiresAt));
  const now = useNow(250, state.status === "pending" && validExpiry);
  const remaining = validExpiry
    ? remainingSeconds(
        { status: approval.status === "pending" ? "pending" : "approved", expiresAt },
        now,
        0,
      )
    : 0;
  const gated = planGate !== null && planGate.action !== "allow";
  const requestRecord = approval.request as Record<string, unknown>;
  const gate = readKernelGate(
    kernelGate ?? requestRecord.kernelGate ?? requestRecord.gate,
  );
  const respond = (decision: ApprovalDecision) => {
    // Fail closed even if a click slips past the disabled buttons.
    if (gated && decision !== "denied") return;
    if (canRespond(approval.status, decision)) onRespond(approval.id, decision);
  };
  return (
    <div
      className={styles.card}
      data-state={state.tone}
      data-plan-gated={gated || undefined}
      aria-label={t("approval.label", "Approval required")}
    >
      <div className={styles.operation}>
        <CategoryIcon category={approval.category} />
        <span>
          <strong>{requestTool(approval, t)}</strong>
          <small>{approvalCategoryLabel(approval.category, t)}</small>
        </span>
      </div>
      <p>{requestDetail(approval, t)}</p>
      {argumentsPreview ? (
        inlineArguments ? (
          <pre className={`${styles.arguments} ${styles.inlineArguments}`}>{argumentsPreview}</pre>
        ) : (
          <details className={styles.arguments}>
            <summary>{t("approval.reviewArguments", "Review arguments")}</summary>
            <pre>{argumentsPreview}</pre>
          </details>
        )
      ) : null}
      <p className={styles.expiry} data-expiry={validExpiry ? "set" : hasExpiry ? "invalid" : "none"}>
        {validExpiry ? (
          <>
            <time dateTime={expiresAt}>{t("approval.expiresAt", "Expires {{time}}", { time: expiresAt })}</time>
            {state.status === "pending" ? ` · ${formatRemaining(remaining)} ${t("approval.remaining", "remaining")}` : null}
          </>
        ) : hasExpiry ? (
          t("approval.invalidExpiry", "Expiry unavailable")
        ) : (
          t("approval.noExpiry", "No expiry set")
        )}
      </p>
      {gated ? (
        <p className={styles.planGate} data-plan-gate={planGate.action} role="status">
          {planGate.reason ??
            t(
              "approval.planGate",
              "The plan must be approved before this call can run.",
            )}
        </p>
      ) : null}
      {gate ? (
        <p
          className={styles.kernelGate}
          data-kernel-gate={gate.decision}
          role="status"
        >
          {kernelGateLabel(gate.decision, t)}
          {gate.reason ? `: ${gate.reason}` : ""}
        </p>
      ) : null}
      {state.status === "pending" ? (
        <div className={styles.actions}>
          <button
            type="button"
            onClick={() => respond("approved_once")}
            disabled={busy || gated}
          >
            {t("approval.allowOnce", "Allow once")}
          </button>
          <button
            type="button"
            onClick={() => respond("approved_session")}
            disabled={busy || gated}
          >
            {sessionLabel(approval, t)}
          </button>
          <button
            className={styles.danger}
            type="button"
            onClick={() => respond("denied")}
            disabled={busy}
          >
            {t("approval.deny", "Deny")}
          </button>
        </div>
      ) : (
        <p className={styles.outcome} role="status" aria-live="polite" aria-atomic="true">
          {outcomeLabel(state.status, t)}
        </p>
      )}
    </div>
  );
}
