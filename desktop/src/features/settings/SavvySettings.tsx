/**
 * Savvy — optional computer-use safety layer opt-in.
 *
 * Machine-local preference only, off by default. The toggle reads and writes
 * the same `savvy.enabled` key in `~/.dirgha/config.json` that
 * `dirgha savvy enable|disable` writes, through the local
 * `savvy/status` and `savvy/set-enabled` RPC methods. This toggle never
 * installs, probes or starts Savvy: it records the preference the CLI's lazy
 * MCP loader reads, and the status line never claims a live connection. The
 * Computer Use panel's Set up action runs `dirgha computer setup` through
 * `savvy/setup` when the user asks for it.
 *
 * When the sidecar is unreachable (browser-only or offline builds), the
 * preference falls back to localStorage and the card says so instead of
 * pretending the CLI config was updated.
 */

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import type { SavvyStatusResult } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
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

export interface SavvySettingsProps {
  runtime?: ClientRuntime | null;
}

type Connection = "loading" | "rpc" | "local";

function localStatus(): SavvyStatusResult {
  return {
    enabled: loadSavvyEnabled(browserStorage()),
    installed: false,
    command: null,
    source: null,
    configPath: "",
    hint: null,
    warning: null,
  };
}

export function SavvySettings({ runtime }: SavvySettingsProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const toggleId = useId();
  const statusId = useId();
  const [connection, setConnection] = useState<Connection>("loading");
  const [status, setStatus] = useState<SavvyStatusResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [fallbackError, setFallbackError] = useState<string | null>(null);

  const useLocalFallback = useCallback(() => {
    setConnection("local");
    setStatus(localStatus());
  }, []);

  useEffect(() => {
    let active = true;
    if (!runtime) {
      useLocalFallback();
      return () => {
        active = false;
      };
    }
    runtime
      .request("savvy/status", {})
      .then((result) => {
        if (!active) return;
        setStatus(result);
        setConnection("rpc");
      })
      .catch(() => {
        if (!active) return;
        useLocalFallback();
      });
    return () => {
      active = false;
    };
  }, [runtime, useLocalFallback]);

  const onChange = async (next: boolean) => {
    if (busy) return;
    setBusy(true);
    setFallbackError(null);
    if (connection === "rpc" && runtime) {
      try {
        const result = await runtime.request("savvy/set-enabled", {
          enabled: next,
        });
        setStatus(result);
      } catch {
        // The CLI config could not be written. Keep the honest offline
        // behaviour rather than claiming the preference reached the CLI.
        saveSavvyEnabled(browserStorage(), next);
        setConnection("local");
        setStatus(localStatus());
        setFallbackError(
          t(
            "settings.savvy.saveFailed",
            "The Dirgha CLI config could not be updated. This preference is stored on this device only.",
          ),
        );
      }
    } else {
      saveSavvyEnabled(browserStorage(), next);
      setStatus(localStatus());
    }
    setBusy(false);
  };

  if (!status) {
    return (
      <section className={styles.formCard} aria-labelledby={headingId}>
        <header>
          <div>
            <h2 id={headingId}>{t("settings.savvy.title", "Dirgha Computer Use (Savvy)")}</h2>
          </div>
        </header>
        <p className={styles.note} role="status">
          {t("settings.savvy.loading", "Checking Dirgha Computer Use preference…")}
        </p>
      </section>
    );
  }

  const enabled = status.enabled;
  // One install line, never two: the status sentence names the state and
  // this line carries the command (the server's hint when present).
  const installHint =
    status.hint ??
    (enabled && !status.installed
      ? t(
          "settings.savvy.installHint",
          "Install it with pip install dirgha-savvy (or set SAVVY_BIN); Desktop does not install it.",
        )
      : null);

  return (
    <section
      id={SETTINGS_ANCHORS.savvy}
      className={styles.formCard}
      aria-labelledby={headingId}
      tabIndex={-1}
    >
      <header>
        <div>
          <h2 id={headingId}>{t("settings.savvy.title", "Dirgha Computer Use (Savvy)")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.savvy.description",
          "Dirgha Computer Use (Savvy) is an optional computer-use safety layer (the dirgha-savvy Python package and MCP server). It is disabled by default. Turning this preference on writes savvy.enabled in your Dirgha CLI config (~/.dirgha/config.json), the same setting as dirgha savvy enable. This toggle never installs or starts it; the Set up action in the Computer Use panel runs dirgha computer setup for you.",
        )}
      </p>
      <div className={savvyStyles.toggleRow}>
        <input
          id={toggleId}
          type="checkbox"
          checked={enabled}
          disabled={busy}
          aria-describedby={statusId}
          onChange={(event) => void onChange(event.target.checked)}
        />
        <label htmlFor={toggleId}>
          {t(
            "settings.savvy.toggleLabel",
            "Enable Dirgha Computer Use (experimental)",
          )}
        </label>
      </div>
      <p
        id={statusId}
        role="status"
        className={savvyStyles.status}
        data-enabled={enabled}
        data-connection={connection}
      >
        {connection === "local"
          ? enabled
            ? t(
                "settings.savvy.statusLocalEnabled",
                "Dirgha Computer Use preference enabled on this device only. The Dirgha CLI config was not reached; run dirgha savvy enable to opt in for the CLI.",
              )
            : t("settings.savvy.statusDisabled", "Dirgha Computer Use is disabled.")
          : enabled
            ? status.installed && status.command
              ? t(
                  "settings.savvy.statusEnabledInstalled",
                  "Dirgha Computer Use preference enabled. Executable detected at {{command}}. It runs only when a Dirgha CLI session loads its MCP server; Desktop does not start it.",
                  { command: status.command },
                )
              : t(
                  "settings.savvy.statusEnabledMissing",
                  "Dirgha Computer Use preference enabled, but no savvy executable was found. Install it with pip install dirgha-savvy (or set SAVVY_BIN), or run Set up in the Computer Use panel.",
                )
            : t("settings.savvy.statusDisabled", "Dirgha Computer Use is disabled.")}
      </p>
      {fallbackError ? (
        <p className={savvyStyles.status} role="alert">
          {fallbackError}
        </p>
      ) : null}
      {installHint ? (
        <p className={savvyStyles.status} role="note">
          {installHint}
        </p>
      ) : null}
      {status.warning ? (
        <p className={savvyStyles.status} role="alert">
          {status.warning}
        </p>
      ) : null}
      {connection === "rpc" && status.configPath ? (
        <p className={styles.note}>
          {t("settings.savvy.configPath", "CLI config: {{path}}", {
            path: status.configPath,
          })}
        </p>
      ) : null}
      <p className={styles.note}>
        {t(
          "settings.savvy.readiness",
          "Dirgha Computer Use runs through the Dirgha CLI MCP integration when installed and enabled there. This preference is stored on this machine only; use Set up in the Computer Use panel to install the engine, choose a model and run the smoke test.",
        )}
      </p>
      <h3 className={savvyStyles.capabilitiesTitle}>
        {t("settings.savvy.whatTitle", "What Dirgha Computer Use does")}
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
          "Dry-run is the default: Dirgha Computer Use plans and reports without acting until real actions are allowed. Executing actions requires explicit approval.",
        )}
      </p>
    </section>
  );
}
