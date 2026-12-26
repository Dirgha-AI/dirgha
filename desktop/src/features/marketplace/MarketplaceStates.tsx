/**
 * Shared marketplace screen states and chrome.
 *
 * Every screen renders from server data and nothing else: loading, empty,
 * error with retry, offline/stale, denied and pending-operation states are
 * distinct, and a stale answer is always marked stale.
 */

import {
  CircleAlert,
  Inbox,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
  WifiOff,
} from "lucide-react";
import { useId, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { OperationError } from "../management/OperationError";
import type {
  MarketplaceCommandResult,
  MarketplaceError,
  MarketplaceFreshness,
  MarketplacePermissions,
} from "./marketplaceClient";
import { formatDateTime, humanizeToken } from "./format";
import styles from "./MarketplaceWorkspace.module.css";

export function MarketplaceLoading({ label }: { label?: string }) {
  const { t } = useTranslation();
  return (
    <div className={styles.loading} role="status" aria-live="polite" aria-busy="true">
      <LoaderCircle size={18} className={styles.spinner} aria-hidden="true" />
      <span>{label ?? t("marketplace.loading", "Loading marketplace data…")}</span>
    </div>
  );
}

export function MarketplaceEmpty({
  title,
  children,
  action,
  icon,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className={styles.empty} data-testid="marketplace-empty">
      <span className={styles.emptyIcon} aria-hidden="true">
        {icon ?? <Inbox size={20} />}
      </span>
      <h3>{title}</h3>
      {children ? <div className={styles.emptyBody}>{children}</div> : null}
      {action ? <div className={styles.emptyAction}>{action}</div> : null}
    </div>
  );
}

function errorCopy(
  error: MarketplaceError,
  t: (key: string, fallback: string) => string,
): { title: string; explanation: string; permissionExplanation?: string } {
  switch (error.kind) {
    case "not-configured":
      return {
        title: t("marketplace.error.notConfiguredTitle", "Marketplace service not connected"),
        explanation: t(
          "marketplace.error.notConfiguredExplanation",
          "Connect the Abundance marketplace service to load orders, wallet, receipts, disputes and reputation. No data is shown until it answers.",
        ),
      };
    case "denied":
      return {
        title: t("marketplace.error.deniedTitle", "Permission required"),
        explanation: t(
          "marketplace.error.deniedExplanation",
          "Your role cannot read this marketplace view.",
        ),
        permissionExplanation: t(
          "marketplace.error.deniedPermission",
          "Ask a workspace administrator to grant the marketplace role you need. Read-only views stay available where your role allows them.",
        ),
      };
    case "unreachable":
    case "timeout":
      return {
        title: t("marketplace.error.offlineTitle", "Marketplace service unreachable"),
        explanation: t(
          "marketplace.error.offlineExplanation",
          "The Abundance marketplace service did not answer. Check the connection and try again; nothing was changed.",
        ),
      };
    case "conflict":
      return {
        title: t("marketplace.error.conflictTitle", "The record changed"),
        explanation: t(
          "marketplace.error.conflictExplanation",
          "Another action changed this record since it was read. Refresh to see the current revision before trying again.",
        ),
      };
    case "invalid":
      return {
        title: t("marketplace.error.invalidTitle", "The request was rejected"),
        explanation: t(
          "marketplace.error.invalidExplanation",
          "The marketplace service rejected the terms or evidence. Review the details and correct the request.",
        ),
      };
    case "not-found":
      return {
        title: t("marketplace.error.notFoundTitle", "Record not found"),
        explanation: t(
          "marketplace.error.notFoundExplanation",
          "The marketplace service has no record for this request. It may have been removed or belong to another workspace.",
        ),
      };
    case "unavailable":
      return {
        title: t("marketplace.error.unavailableTitle", "Marketplace service unavailable"),
        explanation: t(
          "marketplace.error.unavailableExplanation",
          "The marketplace service is temporarily unavailable. Try again in a moment; nothing was changed.",
        ),
      };
    default:
      return {
        title: t("marketplace.error.unknownTitle", "The marketplace request failed"),
        explanation: t(
          "marketplace.error.unknownExplanation",
          "The marketplace service did not confirm the request. Check the connection and try again.",
        ),
      };
  }
}

export function MarketplaceErrorState({
  error,
  onRetry,
  retrying = false,
}: {
  error: MarketplaceError;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const { t } = useTranslation();
  const copy = errorCopy(error, t);
  const canRetry = error.retryable && onRetry !== undefined;
  return (
    <OperationError
      error={error}
      title={copy.title}
      explanation={copy.explanation}
      permissionExplanation={copy.permissionExplanation}
      permissionDenied={error.kind === "denied"}
      onRetry={canRetry ? onRetry : undefined}
      retrying={retrying}
    />
  );
}

export function StaleBanner({
  error,
  onRetry,
}: {
  error: MarketplaceError | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={styles.banner} data-tone="warning" role="status" data-testid="marketplace-stale">
      <WifiOff size={16} aria-hidden="true" />
      <div>
        <strong>{t("marketplace.stale.title", "Showing the last loaded data")}</strong>
        <p>
          {error
            ? t("marketplace.stale.detail", "The refresh failed: {{message}}", {
                message: error.message,
              })
            : t("marketplace.stale.detailGeneric", "The refresh failed. Data may be out of date.")}
        </p>
      </div>
      <button type="button" className={styles.button} onClick={onRetry}>
        <RefreshCw size={14} aria-hidden="true" />
        {t("marketplace.retry", "Try again")}
      </button>
    </div>
  );
}

export function PendingOperationBanner({
  result,
  onDismiss,
}: {
  result: MarketplaceCommandResult;
  onDismiss?: () => void;
}) {
  const { t } = useTranslation();
  const tone =
    result.operationStatus === "failed"
      ? "danger"
      : result.operationStatus === "succeeded"
        ? "success"
        : "warning";
  const label =
    result.operationStatus === "pending"
      ? t("marketplace.operation.pending", "Operation pending — do not repeat it")
      : result.operationStatus === "succeeded"
        ? t("marketplace.operation.succeeded", "Operation confirmed")
        : result.operationStatus === "failed"
          ? t("marketplace.operation.failed", "Operation failed")
          : t("marketplace.operation.unknown", "Operation outcome unknown — reconcile before retrying");
  return (
    <div
      className={styles.banner}
      data-tone={tone}
      role={result.operationStatus === "failed" ? "alert" : "status"}
      data-testid="marketplace-operation"
    >
      {result.operationStatus === "failed" ? (
        <CircleAlert size={16} aria-hidden="true" />
      ) : (
        <LoaderCircle size={16} aria-hidden="true" />
      )}
      <div>
        <strong>{label}</strong>
        <p>
          {t("marketplace.operation.detail", "Operation {{operationId}} · job {{jobId}} · revision {{revision}}", {
            operationId: result.operationId,
            jobId: result.jobId,
            revision: result.revision,
          })}
        </p>
        <p className={styles.muted}>
          {t("marketplace.operation.states", "Job: {{job}} · Funds: {{funds}} · Execution: {{execution}}", {
            job: humanizeToken(result.jobState),
            funds: humanizeToken(result.fundsState),
            execution: humanizeToken(result.executionState),
          })}
          {result.externalState
            ? ` · ${t("marketplace.operation.external", "Rail: {{state}}", {
                state: humanizeToken(result.externalState),
              })}`
            : ""}
        </p>
        {result.message ? <p>{result.message}</p> : null}
        {result.receiptRefs.length > 0 ? (
          <p className={styles.muted}>
            {t("marketplace.operation.receipts", "Receipts: {{refs}}", {
              refs: result.receiptRefs.join(", "),
            })}
          </p>
        ) : null}
      </div>
      {onDismiss ? (
        <button type="button" className={styles.button} onClick={onDismiss}>
          {t("marketplace.dismiss", "Dismiss")}
        </button>
      ) : null}
    </div>
  );
}

export function StatusBadge({
  status,
  label,
}: {
  status: string;
  label?: string;
}) {
  return (
    <span className={styles.badge} data-status={status}>
      {label ?? humanizeToken(status)}
    </span>
  );
}

export function ScreenMeta({
  visibility,
  freshness,
  permissions,
  simulation,
  railLabel,
}: {
  visibility: "public" | "private" | "invite-only";
  freshness: MarketplaceFreshness | null;
  permissions: MarketplacePermissions | null;
  simulation?: boolean;
  railLabel?: string | null;
}) {
  const { t } = useTranslation();
  const visibilityLabel =
    visibility === "public"
      ? t("marketplace.visibility.public", "Public")
      : visibility === "invite-only"
        ? t("marketplace.visibility.inviteOnly", "Invite-only")
        : t("marketplace.visibility.private", "Private");
  return (
    <div className={styles.metaRow} data-testid="marketplace-screen-meta">
      <span className={styles.chip} data-tone={visibility === "public" ? "public" : "private"}>
        {visibilityLabel}
      </span>
      {freshness ? (
        <span
          className={styles.chip}
          data-tone={freshness.source === "stale" || freshness.source === "unavailable" ? "warning" : "live"}
          title={t("marketplace.freshness.title", "Observed {{asOf}}", {
            asOf: formatDateTime(freshness.asOf),
          })}
        >
          {t("marketplace.freshness.label", "{{source}} · {{reconciliation}} · {{asOf}}", {
            source: humanizeToken(freshness.source),
            reconciliation: humanizeToken(freshness.reconciliation),
            asOf: formatDateTime(freshness.asOf),
          })}
        </span>
      ) : null}
      {permissions ? (
        <span className={styles.chip} data-tone="neutral">
          {t("marketplace.role.label", "Role: {{role}}", {
            role: humanizeToken(permissions.role),
          })}
        </span>
      ) : null}
      {simulation ? (
        <span className={styles.chip} data-tone="warning">
          {t("marketplace.simulation", "Simulated rail — no real funds move")}
        </span>
      ) : null}
      {railLabel ? (
        <span className={styles.chip} data-tone="neutral">
          {railLabel}
        </span>
      ) : null}
    </div>
  );
}

export interface TabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
}

export function Tabs<T extends string>({
  tabs,
  active,
  onChange,
  label,
}: {
  tabs: readonly TabItem<T>[];
  active: T;
  onChange: (id: T) => void;
  label: string;
}) {
  const baseId = useId();
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    event.preventDefault();
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = tabs.length - 1;
    const target = tabs[next];
    if (!target) return;
    onChange(target.id);
    document.getElementById(`${baseId}-tab-${target.id}`)?.focus();
  };
  return (
    <div className={styles.tabs} role="tablist" aria-label={label}>
      {tabs.map((tab, index) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            id={`${baseId}-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={`${baseId}-panel`}
            tabIndex={selected ? 0 : -1}
            data-active={selected}
            className={styles.tab}
            onClick={() => onChange(tab.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {tab.label}
            {typeof tab.count === "number" ? (
              <span className={styles.tabCount}>{tab.count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function PermissionNote({ children }: { children: ReactNode }) {
  return (
    <p className={styles.permissionNote} role="note">
      <ShieldAlert size={14} aria-hidden="true" />
      {children}
    </p>
  );
}
