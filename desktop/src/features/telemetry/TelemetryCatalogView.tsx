/**
 * The catalog rendered as a readable list — the words the consent dialog
 * asks the user to approve, and the same words the settings card repeats.
 *
 * Nothing here is hand-written copy about telemetry: the event names, the
 * fields and each field's allowed tokens all come from `telemetryCatalog`,
 * so a field cannot be added to the sender without appearing in this list.
 * The preview is the catalog's own sample batch, serialized exactly as the
 * sender would build it, and it never leaves the machine.
 */

import { useTranslation } from "react-i18next";

import {
  TELEMETRY_EXCLUSIONS,
  TELEMETRY_EVENTS,
  type TelemetryBatch,
} from "./telemetryCatalog";
import styles from "./Telemetry.module.css";

/** One event per row, with every declared field and its whole domain. */
export function TelemetryEventList() {
  return (
    <ul className={styles.eventList} data-testid="telemetry-event-list">
      {TELEMETRY_EVENTS.map((spec) => (
        <li key={spec.name}>
          <span className={styles.eventName}>{spec.name}</span>
          <span className={styles.eventSummary}>{spec.summary}</span>
          <ul className={styles.fieldList}>
            {spec.fields.map((field) => (
              <li key={field.name}>
                <span className={styles.fieldName}>{field.name}</span>
                {" — "}
                {field.description}{" "}
                <span className={styles.fieldValues}>
                  [{field.values.join(" | ")}]
                </span>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

/** What is never sent, in the same list the dialog and card show. */
export function TelemetryExclusionList() {
  const { t } = useTranslation();
  return (
    <>
      <p className={styles.note}>
        {t("settings.telemetry.neverTitle", "Never sent, under any setting:")}
      </p>
      <ul className={styles.exclusions} data-testid="telemetry-exclusions">
        {TELEMETRY_EXCLUSIONS.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </>
  );
}

/**
 * The local preview. Rendered from the same batch builder the sender uses,
 * so what a user reads here is the schema the transport is handed.
 */
export function TelemetryPreview({ batch }: { batch: TelemetryBatch }) {
  const { t } = useTranslation();
  return (
    <div data-testid="telemetry-preview">
      <p className={styles.previewLabel}>
        {t(
          "settings.telemetry.previewLabel",
          "Local preview — this exact payload is what a sender would produce. Nothing is transmitted by opening it.",
        )}
      </p>
      <pre className={styles.preview}>{JSON.stringify(batch, null, 2)}</pre>
    </div>
  );
}
