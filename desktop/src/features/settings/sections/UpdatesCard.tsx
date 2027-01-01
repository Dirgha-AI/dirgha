/** Application updates — extracted from the old SettingsPage unchanged. */

import { Download, Rocket } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  ClientRuntime,
  DesktopUpdateInfo,
  DesktopUpdateProgress,
} from "../../../rpc/contracts";
import { SETTINGS_ANCHORS } from "../settingsAnchors";
import styles from "../../management/ManagementWorkspace.module.css";
import {
  classifyUpdateError,
  downloadPercent,
} from "../updates/updateChannel";
import {
  markUpdateAutoChecked,
  readUpdateAutoCheck,
  setUpdateAutoCheck,
  shouldAutoCheck,
  type UpdateAutoCheckRecord,
  type UpdateAutoCheckStorage,
} from "../updates/updateAutoCheck";

type UpdateState = "idle" | "checking" | "current" | "available" | "installing";

function browserStorage(): UpdateAutoCheckStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function UpdatesCard({ runtime }: { runtime: ClientRuntime }) {
  const { t } = useTranslation();
  const [updateInfo, setUpdateInfo] = useState<DesktopUpdateInfo | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState>("idle");
  const [updateProgress, setUpdateProgress] =
    useState<DesktopUpdateProgress | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [autoCheck, setAutoCheck] = useState<UpdateAutoCheckRecord>(() =>
    readUpdateAutoCheck(browserStorage()),
  );
  const autoCheckStartedRef = useRef(false);
  const serviceOnly = runtime.host?.updates === false;

  const checkForUpdate = useCallback(async () => {
    setUpdateState("checking");
    setUpdateInfo(null);
    setUpdateProgress(null);
    setUpdateError(null);
    try {
      const update = await runtime.checkForUpdate();
      setUpdateInfo(update);
      setUpdateState(update ? "available" : "current");
    } catch (cause) {
      setUpdateState("idle");
      setUpdateError(classifyUpdateError(cause).message);
    }
  }, [runtime]);

  const installUpdate = async () => {
    setUpdateState("installing");
    setUpdateProgress(null);
    setUpdateError(null);
    try {
      await runtime.installUpdate(setUpdateProgress);
    } catch (cause) {
      setUpdateState("available");
      setUpdateError(classifyUpdateError(cause).message);
    }
  };

  // Opt-in scheduled check: only when the user turned the switch on, and at
  // most once per interval. The timestamp is written after the check so a
  // refused or failing check is retried on the next mount.
  useEffect(() => {
    if (serviceOnly) return;
    if (autoCheckStartedRef.current) return;
    if (!shouldAutoCheck(autoCheck)) return;
    autoCheckStartedRef.current = true;
    void checkForUpdate().then(() => {
      setAutoCheck((previous) => markUpdateAutoChecked(browserStorage(), previous));
    });
  }, [autoCheck, checkForUpdate, serviceOnly]);

  if (serviceOnly) return <section id={SETTINGS_ANCHORS.updates} className={styles.section}>
    <h2>{t("settings.updates.serviceTitle", "Service updates")}</h2><p>{t("settings.updates.serviceBefore", "Update Dirgha on the service machine, then open a fresh link with")} <code>dirgha web</code>{t("settings.updates.serviceAfter", ". Reload this page after updating.")}</p>
  </section>;

  const toggleAutoCheck = (enabled: boolean) => {
    autoCheckStartedRef.current = false;
    setAutoCheck(setUpdateAutoCheck(browserStorage(), enabled));
  };

  return (
    <section id={SETTINGS_ANCHORS.updates} className={styles.section}>
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.updates.title", "Application updates")}</h2>
        </div>
        <div className={styles.headerActions}>
          {updateInfo ? (
            <button
              className={styles.primaryButton}
              type="button"
              disabled={updateState === "installing"}
              onClick={() => void installUpdate()}
            >
              <Download size={14} />
              {updateState === "installing"
                ? updateProgressLabel(updateProgress, t)
                : `${t("settings.updates.install", "Install")} ${updateInfo.version}`}
            </button>
          ) : null}
          <button
            className={styles.secondaryButton}
            type="button"
            disabled={updateState === "checking" || updateState === "installing"}
            onClick={() => void checkForUpdate()}
          >
            <Rocket size={14} />
            {updateState === "checking" ? t("settings.updates.checking", "Checking…") : t("settings.updates.check", "Check for updates")}
          </button>
        </div>
      </header>
      {updateError ? <p className={styles.errorBanner}>{updateError}</p> : null}
      <p className={styles.note}>
        {updateStatusMessage(updateState, updateInfo, updateProgress, t)}
      </p>
      <label>
        <input
          type="checkbox"
          checked={autoCheck.enabled}
          onChange={(event) => toggleAutoCheck(event.target.checked)}
        />
        {t("settings.updates.autoCheck", "Check for updates automatically once a day")}
      </label>
      {updateInfo?.body ? <p>{updateInfo.body}</p> : null}
    </section>
  );
}

function updateProgressLabel(
  progress: DesktopUpdateProgress | null,
  t: (key: string, defaultValue: string) => string,
): string {
  if (!progress || progress.phase === "started") return t("settings.updates.preparing", "Preparing…");
  if (progress.phase === "finished") return t("settings.updates.installing", "Installing…");
  const percentage = downloadPercent(progress);
  if (percentage === null) return t("settings.updates.downloading", "Downloading…");
  return `${t("settings.updates.downloading", "Downloading…").replace("…", "")} ${percentage}%`;
}

function updateStatusMessage(
  state: UpdateState,
  update: DesktopUpdateInfo | null,
  progress: DesktopUpdateProgress | null,
  t: (key: string, defaultValue: string, options?: Record<string, string>) => string,
): string {
  if (state === "checking")
    return t("settings.updates.checkingNote", "Checking the configured signed release channel.");
  if (state === "current") return t("settings.updates.upToDate", "This installation is up to date.");
  if (state === "available" && update) {
    return t("settings.updates.available", "Dirgha {{version}} is available. The package signature is verified before installation.", { version: update.version });
  }
  if (state === "installing") return updateProgressLabel(progress, t);
  return t("settings.updates.idle", "Updates are checked only when requested. Development builds may not configure a release channel.");
}
