/**
 * A shared operation failure is distinct from an empty result or a disabled
 * value. Raw transport detail is secondary to a stable, localized recovery
 * instruction; permission is never represented as a retryable transport fault.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { CircleAlert, RefreshCw, ShieldAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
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
  // Exit intent survives a replaced error message and a settled promise.
  // Duplicate-click protection has the independent, request-scoped lifetime.
  const retryRequested = useRef(false);
  const retryLock = useRef<Promise<unknown> | null>(null);
  const [retryPending, setRetryPending] = useState(false);
  useEffect(() => {
    // Move users to a newly revealed failure, not to the technical details.
    // A modal
    // above this alert owns focus until it closes.
    if (!focus) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      !panelRef.current?.contains(active)
    ) returnFocus.current = active;
    if (!panelRef.current?.contains(active)) panelRef.current?.focus();
  }, [message, focus]);
  useEffect(() => {
    // Passive cleanup runs after React detaches this ref; retain the mounted
    // alert so an outside control is never mistaken for its departing focus.
    const panel = panelRef.current;
    return () => {
      if (!retryRequested.current || !returnFocus.current?.isConnected) return;
      const active = document.activeElement;
      if (!active || active === document.body || panel?.contains(active)) {
        returnFocus.current.focus();
      }
    };
  }, []);
  const retry = () => {
    if (!onRetry || retrying || retryLock.current !== null) return;
    retryRequested.current = true;
    setRetryPending(true);
    let attempt: Promise<unknown>;
    try {
      // Start the action synchronously, but do not clear focus intent when
      // its promise settles: parent state may remove this alert afterward.
      attempt = Promise.resolve(onRetry());
    } catch {
      retryLock.current = null;
      setRetryPending(false);
      return;
    }
    retryLock.current = attempt;
    const release = () => {
      if (retryLock.current !== attempt) return;
      retryLock.current = null;
      setRetryPending(false);
    };
    void attempt.then(release, release);
  };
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
      aria-busy={retrying || retryPending}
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
            onClick={retry}
            // Native disabled blurs a focused button in Chromium before any
            // effect can recover it. aria-disabled plus a click/keyboard guard
            // keeps the pending action operable to assistive technology and
            // preserves the same focused element through the request.
            aria-disabled={retrying || retryPending || undefined}
          >
            <RefreshCw size={14} aria-hidden={true} className={retrying || retryPending ? styles.spinner : undefined} />
            {retrying || retryPending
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
