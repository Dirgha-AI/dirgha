/**
 * Honest state block for an async surface: every state says what happened in
 * words, and colour is never the only signal. `loading`/`empty` are polite
 * status regions, `error` is an assertive alert, `offline` and `unavailable`
 * explain why there is nothing to show rather than pretending the surface is
 * empty. A retry is only rendered when the caller can actually retry.
 */

import { AlertCircle, CloudOff, Inbox, LoaderCircle, ShieldAlert } from "lucide-react";
import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";

import styles from "./HonestState.module.css";

export type HonestStateKind = "loading" | "empty" | "error" | "offline" | "unavailable";

interface StateCopy {
  key: string;
  fallback: string;
  Icon: ComponentType<{ size?: number; className?: string; "aria-hidden"?: boolean }>;
}

const STATES: Record<HonestStateKind, StateCopy> = {
  loading: {
    key: "honestState.loading",
    fallback: "Loading…",
    Icon: LoaderCircle,
  },
  empty: {
    key: "honestState.empty",
    fallback: "Nothing here yet",
    Icon: Inbox,
  },
  error: {
    key: "honestState.error",
    fallback: "Something went wrong",
    Icon: AlertCircle,
  },
  offline: {
    key: "honestState.offline",
    fallback: "You're offline",
    Icon: CloudOff,
  },
  unavailable: {
    key: "honestState.unavailable",
    fallback: "Not available",
    Icon: ShieldAlert,
  },
};

export interface HonestStateProps {
  state: HonestStateKind;
  /** Overrides the default state sentence; keep it a full sentence with a reason. */
  title?: string;
  /** Optional second line with the concrete cause or what to do next. */
  detail?: string;
  onRetry?: () => void;
  retryLabel?: string;
  compact?: boolean;
}

export function HonestState({
  state,
  title,
  detail,
  onRetry,
  retryLabel,
  compact = false,
}: HonestStateProps) {
  const { t } = useTranslation();
  const copy = STATES[state];
  const Icon = copy.Icon;
  const urgent = state === "error";
  const canRetry = onRetry !== undefined && state !== "loading";
  return (
    <div
      className={compact ? `${styles.state} ${styles.compact}` : styles.state}
      data-state={state}
      role={urgent ? "alert" : "status"}
      aria-live={urgent ? "assertive" : "polite"}
      aria-busy={state === "loading"}
    >
      <Icon className={styles.icon} size={18} aria-hidden={true} />
      <div className={styles.copy}>
        <strong>{title ?? t(copy.key, copy.fallback)}</strong>
        {detail ? <span>{detail}</span> : null}
      </div>
      {canRetry ? (
        <button className={styles.retry} type="button" onClick={onRetry}>
          {retryLabel ?? t("honestState.retry", "Try again")}
        </button>
      ) : null}
    </div>
  );
}
