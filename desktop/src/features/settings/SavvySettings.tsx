/**
 * Savvy — optional computer-use safety layer opt-in.
 *
 * Machine-local preference only, off by default. Desktop does not install,
 * probe, or start Savvy: enabling this records the user's choice, and Savvy
 * runs through the Dirgha CLI MCP integration only when it is also installed
 * and enabled there (`dirgha savvy enable`). The status line never claims a
 * live connection because this surface has no evidence of one.
 */

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import styles from "../management/ManagementWorkspace.module.css";
import { SETTINGS_ANCHORS } from "./settingsAnchors";
import savvyStyles from "./SavvySettings.module.css";

export const SAVVY_ENABLED_KEY = "dirgha.savvy.enabled";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Anything other than the exact stored "true" means off. */
export function loadSavvyEnabled(
  storage: StorageLike | null | undefined,
): boolean {
  try {
    return storage?.getItem(SAVVY_ENABLED_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveSavvyEnabled(
  storage: StorageLike | null | undefined,
  enabled: boolean,
): void {
  try {
    storage?.setItem(SAVVY_ENABLED_KEY, enabled ? "true" : "false");
  } catch {
    // Storage can be unavailable (private mode, quota). The toggle still
    // applies for this session; failing the click would be worse.
  }
}

function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

const SAVVY_CAPABILITIES = [
  {
    key: "observe",
    name: "Observe",
    description: "Inspect the current screen and application state before acting.",
  },
  {
    key: "plan",
    name: "Plan",
    description: "Propose the next step before touching anything.",
  },
  {
    key: "gate",
    name: "Gate",
    description: "Check each proposed action against safety rules.",
  },
  {
    key: "act",
    name: "Act",
    description: "Perform an approved action through the computer-use layer.",
  },
  {
    key: "receipt",
    name: "Receipt",
    description: "Record what was observed, planned, and done for review.",
  },
] as const;

export function SavvySettings() {
  const { t } = useTranslation();
  const headingId = useId();
  const toggleId = useId();
  const statusId = useId();
  const [enabled, setEnabled] = useState<boolean>(() =>
    loadSavvyEnabled(browserStorage()),
  );

  const onChange = (next: boolean) => {
    setEnabled(next);
    saveSavvyEnabled(browserStorage(), next);
  };

  return (
    <section
      id={SETTINGS_ANCHORS.savvy}
      className={styles.formCard}
      aria-labelledby={headingId}
      tabIndex={-1}
    >
      <header>
        <div>
          <h2 id={headingId}>{t("settings.savvy.title", "Savvy")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.savvy.description",
          "Savvy is an optional computer-use safety layer (the dirgha-savvy Python package and MCP server). It is disabled by default. Turning this preference on only exposes Savvy to Desktop when it is also installed and enabled in the Dirgha CLI with dirgha savvy enable — Desktop never installs it.",
        )}
      </p>
      <div className={savvyStyles.toggleRow}>
        <input
          id={toggleId}
          type="checkbox"
          checked={enabled}
          aria-describedby={statusId}
          onChange={(event) => onChange(event.target.checked)}
        />
        <label htmlFor={toggleId}>
          {t(
            "settings.savvy.toggleLabel",
            "Enable Savvy computer use (experimental)",
          )}
        </label>
      </div>
      <p
        id={statusId}
        role="status"
        className={savvyStyles.status}
        data-enabled={enabled}
      >
        {enabled
          ? t(
              "settings.savvy.statusEnabled",
              "Savvy preference enabled. Savvy is not installed, probed, or started by Desktop; it runs only when it is also installed and enabled in the Dirgha CLI.",
            )
          : t("settings.savvy.statusDisabled", "Savvy is disabled.")}
      </p>
      <p className={styles.note}>
        {t(
          "settings.savvy.readiness",
          "Savvy runs through the Dirgha CLI MCP integration when installed and enabled there. This preference is stored on this machine only; Desktop does not probe, install, or start Savvy.",
        )}
      </p>
      <h3 className={savvyStyles.capabilitiesTitle}>
        {t("settings.savvy.whatTitle", "What Savvy does")}
      </h3>
      <ul className={savvyStyles.capabilities}>
        {SAVVY_CAPABILITIES.map((capability) => (
          <li key={capability.key}>
            <strong>
              {t(
                `settings.savvy.what.${capability.key}.name`,
                capability.name,
              )}
            </strong>
            <span>
              {t(
                `settings.savvy.what.${capability.key}.description`,
                capability.description,
              )}
            </span>
          </li>
        ))}
      </ul>
      <p className={styles.note}>
        {t(
          "settings.savvy.guardrails",
          "Dry-run is the default: Savvy plans and reports without acting until real actions are allowed. Executing actions requires explicit approval.",
        )}
      </p>
    </section>
  );
}
