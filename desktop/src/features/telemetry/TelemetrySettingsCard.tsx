/**
 * Settings → Usage data: the standing half of telemetry consent.
 *
 * The first-run dialog asks once; this card is where the answer is revisited.
 * It reads the same versioned record, shows whether sending is on, states
 * that this build has no endpoint configured, lists the exact events and
 * fields, and offers the local preview. Turning the switch off takes effect
 * immediately — the client drops anything queued — and turning it back on
 * writes a fresh record for the current payload version.
 *
 * The card never claims delivery. Until a transport that can accept a batch
 * ships, the honest sentence is that nothing leaves the machine, and the
 * preview is what proves the payload shape.
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import styles from "../management/ManagementWorkspace.module.css";
import {
  TelemetryEventList,
  TelemetryExclusionList,
  TelemetryPreview,
} from "./TelemetryCatalogView";
import {
  createTelemetryClient,
  previewTelemetry,
  type TelemetryClient,
} from "./telemetryClient";
import { TELEMETRY_PAYLOAD_VERSION } from "./telemetryCatalog";
import viewStyles from "./Telemetry.module.css";

export interface TelemetrySettingsCardProps {
  /** Tests inject a client over memory storage and a fake transport. */
  client?: TelemetryClient;
}

export function TelemetrySettingsCard({ client }: TelemetrySettingsCardProps) {
  const { t } = useTranslation();
  // One client for the card's lifetime: it holds the queue and re-reads the
  // record on every gate, so the switch cannot drift from what is stored.
  const [telemetry] = useState(() => client ?? createTelemetryClient());
  const [state, setState] = useState(() => telemetry.consent());
  const [previewOpen, setPreviewOpen] = useState(false);

  useEffect(() => {
    setState(telemetry.consent());
    return telemetry.subscribe(setState);
  }, [telemetry]);

  const hydrated = telemetry.hydrated();
  const persistence = telemetry.persistence();
  const enabled = state.status === "opted-in";
  const decidedAt =
    state.status === "needs-consent"
      ? state.record?.decidedAt ?? null
      : state.record.decidedAt;

  const setOptIn = (optedIn: boolean) => {
    telemetry.setOptIn(optedIn);
    setState(telemetry.consent());
    if (!optedIn) setPreviewOpen(false);
  };

  return (
    <section className={styles.formCard}>
      <header>
        <div>
          <h2>{t("settings.telemetry.title", "Usage data")}</h2>
        </div>
        <span className={viewStyles.statePill} data-state={enabled ? "on" : "off"}>
          {enabled
            ? t("settings.telemetry.state.on", "On")
            : t("settings.telemetry.state.off", "Off")}
        </span>
      </header>

      <div className={viewStyles.card}>
        <label className={viewStyles.toggleRow}>
          <input
            type="checkbox"
            checked={enabled}
            disabled={!hydrated}
            onChange={(event) => setOptIn(event.target.checked)}
          />
          <span>
            {t(
              "settings.telemetry.toggle",
              "Send anonymous usage events from this machine",
            )}
            <small>
              {t(
                "settings.telemetry.toggleDetail",
                "Off unless you turn it on. Off again the moment you turn it back off.",
              )}
            </small>
          </span>
        </label>

        <p className={viewStyles.intro}>
          {!hydrated
            ? t(
                "settings.telemetry.checking",
                "Checking the saved consent record with the app server…",
              )
            : state.status === "needs-consent"
            ? state.record
              ? t(
                  "settings.telemetry.stale",
                  "The event list changed since your last answer, so sending stays off until you answer again.",
                )
              : t(
                  "settings.telemetry.undecided",
                  "No answer recorded yet. Sending is off by default.",
                )
            : t(
                "settings.telemetry.decidedAt",
                "Your answer was recorded on {{date}}.",
                { date: decidedAt ?? "" },
              )}
        </p>

        <p className={viewStyles.note}>
          {t(
            "settings.telemetry.noEndpoint",
            "This build has no telemetry endpoint configured: even with this on, nothing leaves your machine yet. The preview shows the exact payload a sender would produce.",
          )}
        </p>

        {persistence.kind === "memory" ? (
          <p
            className={viewStyles.note}
            role="note"
            data-testid="telemetry-persistence-fallback"
          >
            {t("settings.telemetry.persistenceFallback", {
              defaultValue:
                persistence.message ??
                "This answer lasts for this session only.",
            })}
          </p>
        ) : null}

        <p className={viewStyles.note}>
          {t(
            "settings.telemetry.payloadVersion",
            "Event list version {{version}}. When the list changes, Dirgha asks again instead of reusing this answer.",
            { version: TELEMETRY_PAYLOAD_VERSION },
          )}
        </p>

        <p className={viewStyles.note}>
          {t(
            "settings.telemetry.emitted",
            "The shell records desktop.app.launched today. The whole list is shown because your consent covers all of it: adding an event to the list changes the version above and asks you again.",
          )}
        </p>

        <TelemetryEventList />
        <TelemetryExclusionList />

        <footer>
          <button
            type="button"
            aria-expanded={previewOpen}
            onClick={() => setPreviewOpen((open) => !open)}
          >
            {previewOpen
              ? t("settings.telemetry.previewHide", "Hide preview")
              : t("settings.telemetry.previewShow", "Preview events")}
          </button>
        </footer>
        {previewOpen ? <TelemetryPreview batch={previewTelemetry()} /> : null}
      </div>
    </section>
  );
}
