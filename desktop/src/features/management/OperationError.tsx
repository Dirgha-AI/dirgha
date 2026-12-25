/**
 * A shared operation failure is distinct from an empty result or a disabled
 * value. Raw transport detail is secondary to a stable, localized recovery
 * instruction; permission is never represented as a retryable transport fault.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { CircleAlert, RefreshCw, ShieldAlert } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";

import styles from "./OperationError.module.css";


interface OperationErrorProps {
  error: unknown;
  title?: string;
  explanation?: string;
  permissionExplanation?: string;
  onRetry?: (() => void | Promise<unknown>) | undefined;
  retrying?: boolean;
  permissionDenied?: boolean;
  /** Do not move focus behind an active modal; reveal focuses the alert later. */
  focus?: boolean;
}

/** An operation failure is distinct from an empty result or a disabled value. */
export function OperationError({
  error,
  title,
  explanation,
  permissionExplanation,
  onRetry,
  retrying = false,
  permissionDenied,
  focus = true,
}: OperationErrorProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const explanationId = useId();
  const panelRef = useRef<HTMLElement>(null);
  // Permission is supplied by a trusted, typed source—not parsed from prose.
  const denied = permissionDenied === true;
  const message = errorMessage(error);
  const returnFocus = useRef<HTMLElement | null>(null);
  const retryRequested = useRef(false);
  useEffect(() => {
    if (retrying) retryRequested.current = true;
  }, [retrying]);
  useEffect(() => {
    // Move keyboard and screen-reader users to a newly revealed failure, not
    // to the raw error string hidden inside the details disclosure. A modal
    // above this alert owns focus until it closes.
    if (!focus) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      !panelRef.current?.contains(active)
    ) returnFocus.current = active;
    panelRef.current?.focus();
  }, [message, focus]);
  useEffect(() => () => {
    // Successful retries remove the alert. Do not strand focus on the document
    // body; restore a still-mounted initiating control, such as the row switch.
    if (retryRequested.current && returnFocus.current?.isConnected) {
      returnFocus.current.focus();
    }
  }, []);
  return (
    <section
      ref={panelRef}
      data-testid="operation-error"
      tabIndex={-1}
      className={styles.panel}
      data-kind={denied ? "permission" : "error"}
      role="alert"
      aria-labelledby={titleId}
      aria-describedby={explanationId}
      aria-busy={retrying}
    >
      {denied ? <ShieldAlert size={20} aria-hidden={true} /> : <CircleAlert size={20} aria-hidden={true} />}
      <div className={styles.content}>
        <h2 id={titleId}>
          {denied
            ? (title ?? t("management.error.permissionTitle", "Permission required"))
            : (title ?? t("management.error.title", "The operation could not be completed"))}
        </h2>
        <p id={explanationId}>
          {denied
            ? (permissionExplanation ?? t(
                "management.error.permissionExplanation",
                "Ask a workspace administrator to grant the required permission. Your current role can continue with read-only access where available.",
              ))
            : (explanation ?? t(
                "management.error.explanation",
                "Check the control-plane connection and try again. The requested change was not confirmed.",
              ))}
        </p>
        <details className={styles.details}>
          <summary>{t("management.error.details", "Technical details")}</summary>
          <pre><code>{message}</code></pre>
        </details>
        {onRetry && !denied ? (
          <button
            className={styles.retry}
            type="button"
            onClick={() => void onRetry()}
            disabled={retrying}
          >
            <RefreshCw size={14} aria-hidden={true} className={retrying ? styles.spinner : undefined} />
            {retrying
              ? t("management.error.retrying", "Retrying…")
              : t("management.error.retry", "Try again")}
          </button>
        ) : null}
      </div>
    </section>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
