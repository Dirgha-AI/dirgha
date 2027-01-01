import { AlertTriangle, RotateCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { BridgeError, SidecarStatus } from "../../rpc/contracts";
import styles from "./FirstLaunchGate.module.css";
import { StartupSkeleton } from "./StartupSkeleton";

interface FirstLaunchGateProps {
  runtime: SidecarStatus;
  error: BridgeError | null;
  busy: boolean;
  onRetry(): void;
}

/**
 * What a launch shows until the local host has reported Ready once. A host
 * that is down on first launch is a blocking state with a retry, never the
 * workspace shell rendered in an error state.
 */
export function FirstLaunchGate({
  runtime,
  error,
  busy,
  onRetry,
}: FirstLaunchGateProps) {
  const { t } = useTranslation();
  const down = runtime.phase === "crashed" || runtime.phase === "stopped";
  if (!down && error === null) return <StartupSkeleton />;

  const detail = runtime.message ?? error?.message ?? null;
  return (
    <div className={styles.gate} role="alert" data-first-launch-gate>
      <div className={styles.card}>
        <AlertTriangle size={22} aria-hidden="true" />
        <h2 className={styles.title}>
          {t("app.firstLaunch.title", "Local service unavailable")}
        </h2>
        <p className={styles.body}>
          {t(
            "app.firstLaunch.body",
            "Dirgha Desktop could not start its local App Server. Retry to start it again.",
          )}
        </p>
        {detail ? <p className={styles.detail}>{detail}</p> : null}
        <button
          className={styles.retry}
          type="button"
          onClick={onRetry}
          disabled={busy}
        >
          <RotateCw size={14} aria-hidden="true" />
          {t("app.firstLaunch.retry", "Retry")}
        </button>
      </div>
    </div>
  );
}
