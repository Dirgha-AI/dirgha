/**
 * Cloud leg of the handoff dialog: offer this Session to a cloud background
 * agent when one is configured, and say plainly when it is not.
 *
 * The panel renders whatever the client reports. It has no success path of its
 * own: `handed_off` appears only after the transport returned a receipt with a
 * handoff id, so an unconfigured or untransported build shows `unavailable`
 * instead of a hopeful "Uploading…" that never finishes.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { CloudOff, CloudUpload } from "lucide-react";
import { useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import type { SessionHandoffBundle } from "./handoffBundle";
import {
  CloudHandoffClient,
  type CloudHandoffTarget,
  type CloudHandoffTransport,
} from "./cloudHandoff";
import styles from "./HandoffDialog.module.css";

export interface CloudHandoffPanelProps {
  /** Null while the Session cannot be exported at all. */
  bundle: SessionHandoffBundle | null;
  /** Null or absent means no cloud target is configured. */
  target?: CloudHandoffTarget | null;
  /** Null or absent means this build has no cloud transport. */
  transport?: CloudHandoffTransport | null;
  /** Injected in tests so `handedOffAt` is deterministic. */
  now?: () => Date;
}

export function CloudHandoffPanel({
  bundle,
  target,
  transport,
  now,
}: CloudHandoffPanelProps) {
  const { t } = useTranslation();
  const client = useMemo(
    () =>
      new CloudHandoffClient({
        target: target ?? null,
        transport: transport ?? null,
        now,
      }),
    [target?.endpoint, target?.label, transport, now],
  );
  const state = useSyncExternalStore(
    (listener) => client.subscribe(listener),
    () => client.state,
  );

  if (!bundle) return null;

  const requesting = state.status === "requesting";

  return (
    <section
      className={styles.cloud}
      aria-label={t("handoff.cloudSection", "Cloud background agent")}
    >
      <p className={styles.cloudHeading}>
        {t("handoff.cloudTitle", "Continue in the cloud")}
      </p>
      {state.status === "unavailable" ? (
        <p className={styles.note}>
          <CloudOff size={14} />
          {t("handoff.cloudUnavailable", "Cloud handoff unavailable: {{reason}}", {
            reason: state.message,
          })}
        </p>
      ) : null}

      <div className={styles.actions}>
        <button
          type="button"
          disabled={requesting || state.status === "unavailable"}
          onClick={() => void client.handoff(bundle)}
        >
          <CloudUpload size={14} />
          {requesting
            ? t("handoff.cloudRequesting", "Handing off…")
            : t("handoff.cloudSend", "Hand off to cloud")}
        </button>
      </div>

      {state.status === "handed_off" ? (
        <p className={styles.notice} role="status">
          {t(
            "handoff.cloudHandedOff",
            "Handed off to {{target}} as {{id}}.",
            {
              target: state.target.label || state.target.endpoint,
              id: state.handoffId,
            },
          )}
        </p>
      ) : null}
      {state.status === "error" ? (
        <p className={styles.alert} role="alert">
          {state.message}
        </p>
      ) : null}
    </section>
  );
}
