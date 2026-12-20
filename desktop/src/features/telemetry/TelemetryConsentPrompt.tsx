/**
 * The first-run consent dialog: asked once per payload version, default off.
 *
 * It renders only when the stored record is missing, unreadable, or was
 * written for a different event list, so it re-asks after a version bump
 * rather than assuming the old answer still applies. Two explicit buttons
 * and no preset: the "keep off" action holds focus, so Enter or a stray
 * Space never turns sending on. Dismissing with Escape records the same
 * answer as "keep off" — a dismissal is not consent, and the next launch
 * does not ask twice for the same version.
 *
 * The dialog is mounted by the desktop entry point rather than inside the
 * reusable App shell, because a first-run modal belongs to the shell that
 * has a first run and must not cover every embedded render of App.
 */

import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Dialog } from "../../components/Dialog";
import {
  TelemetryEventList,
  TelemetryExclusionList,
} from "./TelemetryCatalogView";
import { createTelemetryClient, type TelemetryClient } from "./telemetryClient";
import { telemetryConsentState, type TelemetryConsentState } from "./telemetryConsent";
import styles from "./Telemetry.module.css";

export interface TelemetryConsentPromptProps {
  /** Tests inject a client over memory storage; the shell uses the default. */
  client?: TelemetryClient;
  /** Fired after an answer is recorded, for hosts that want to follow it. */
  onDecided?: (state: TelemetryConsentState) => void;
}

export function TelemetryConsentPrompt({
  client,
  onDecided,
}: TelemetryConsentPromptProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const bodyId = useId();
  const keepOffRef = useRef<HTMLButtonElement | null>(null);
  const [telemetry] = useState(() => client ?? createTelemetryClient());
  const [state, setState] = useState(() => telemetry.consent());

  useEffect(() => {
    setState(telemetry.consent());
    return telemetry.subscribe(setState);
  }, [telemetry]);

  if (!telemetry.hydrated()) return null;
  if (state.status !== "needs-consent") return null;
  const persistence = telemetry.persistence();

  const decide = (optedIn: boolean) => {
    const record = telemetry.setOptIn(optedIn);
    const next = telemetryConsentState(record);
    setState(next);
    onDecided?.(next);
  };

  return (
    <Dialog
      role="alertdialog"
      className={styles.dialog}
      backdropClassName={styles.backdrop}
      labelledBy={titleId}
      aria-describedby={bodyId}
      initialFocus={keepOffRef}
      onClose={() => decide(false)}
    >
      <h2 id={titleId}>
        {t("settings.telemetry.consentTitle", "Share anonymous usage data?")}
      </h2>
      <div id={bodyId} className={styles.card}>
        <p className={styles.intro}>
          {t(
            "settings.telemetry.consentBody",
            "Dirgha Desktop can send a short, fixed list of anonymous usage events so we can see which parts work and which do not. It is off unless you turn it on here, and you can turn it off again at any time in Settings.",
          )}
        </p>
        <p className={styles.note}>
          {t(
            "settings.telemetry.consentHonest",
            "This build has no telemetry endpoint configured, so answering records your choice only — nothing leaves your machine yet.",
          )}
        </p>
        {persistence.kind === "memory" ? (
          <p
            className={styles.note}
            role="note"
            data-testid="telemetry-consent-fallback"
          >
            {t("settings.telemetry.consentFallback", {
              defaultValue:
                persistence.message ??
                "The app server is unavailable, so this answer lasts only for this session.",
            })}
          </p>
        ) : null}
        <TelemetryEventList />
        <TelemetryExclusionList />
      </div>
      <footer>
        <button
          ref={keepOffRef}
          type="button"
          onClick={() => decide(false)}
          data-testid="telemetry-keep-off"
        >
          {t("settings.telemetry.keepOff", "Keep usage data off")}
        </button>
        <button
          type="button"
          className={styles.accept}
          onClick={() => decide(true)}
          data-testid="telemetry-opt-in"
        >
          {t("settings.telemetry.optIn", "Share anonymous usage data")}
        </button>
      </footer>
    </Dialog>
  );
}
