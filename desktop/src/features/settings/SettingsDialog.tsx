/**
 * Settings dialog — the dsh settings-chrome adaptation: a centered modal
 * with a left navigation rail, a content column, and a header carrying the
 * two document-level actions (where writes go, and opening the config file
 * itself). Sections come from `SETTINGS_SECTIONS`; the shell owns zero
 * section copy.
 */

import { FileText, X } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  ConfigScope,
  JsonObject,
  Project,
  SettingsSnapshot,
  SkillInfo,
} from "../../generated/app-server";
import { configScopeLabel } from "../../app/configScope";
import { Dialog } from "../../components/Dialog";
import type { ClientRuntime } from "../../rpc/contracts";
import {
  DEFAULT_SETTINGS_SECTION_ID,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  normalizeSettingsSectionId,
  settingsSectionsForGroup,
  type SettingsSectionId,
} from "./settingsSections";
import type { TelemetryClient } from "../telemetry/telemetryClient";
import styles from "./SettingsDialog.module.css";

interface SettingsDialogProps {
  runtime: ClientRuntime;
  /** Shared RPC-backed consent client; omitted in isolated tests. */
  telemetryClient?: TelemetryClient;
  project: Project | null;
  settings: SettingsSnapshot | null;
  busy: boolean;
  onRefresh(): Promise<void>;
  onUpdate(
    patch: JsonObject,
    scope: ConfigScope,
    riskAcknowledged?: boolean,
  ): Promise<boolean>;
  onClose(): void;
  /** Starts a Session that authors a Skill; threaded into Skills. */
  onCreateSkill?(skill: SkillInfo): Promise<void>;
  initialSection?: SettingsSectionId;
  /** Where focus goes on close when the button that opened it is gone. */
  returnFocus?: RefObject<HTMLElement | null>;
}

export function SettingsDialog({
  runtime,
  telemetryClient,
  project,
  settings,
  busy,
  onRefresh,
  onUpdate,
  onClose,
  onCreateSkill,
  initialSection,
  returnFocus,
}: SettingsDialogProps) {
  const { t } = useTranslation();
  // Untargeted opens land on General, the conventional entry section;
  // a targeted open (or a legacy section id) lands where it was aimed.
  const [activeId, setActiveId] = useState<SettingsSectionId>(() =>
    normalizeSettingsSectionId(initialSection),
  );
  // The dialog can stay mounted while the command palette selects another
  // section over it; follow the new target instead of ignoring it.
  useEffect(() => {
    if (initialSection) setActiveId(normalizeSettingsSectionId(initialSection));
  }, [initialSection]);
  const [scope, setScope] = useState<ConfigScope>("user");
  const [openError, setOpenError] = useState<string | null>(null);
  const canWriteProject = project?.trustState === "trusted";
  const effectiveScope: ConfigScope =
    scope === "project" && canWriteProject ? "project" : "user";
  const active =
    SETTINGS_SECTIONS.find((section) => section.id === activeId) ??
    SETTINGS_SECTIONS.find(
      (section) => section.id === DEFAULT_SETTINGS_SECTION_ID,
    ) ??
    SETTINGS_SECTIONS[0];
  const ActiveSection = active.component;

  useEffect(() => {
    // The server pushes settings.changed when the config file moves under
    // us (another window, an external editor). Refreshing only while the
    // dialog is mounted is the dsh refresh-if-loaded rule: an unopened
    // surface never fetches on background invalidations.
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    void runtime
      .onNotification((note) => {
        if (note.method === "settings.changed") void onRefresh();
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unsubscribe = dispose;
      });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [runtime, onRefresh]);

  const openConfigFile = async () => {
    if (!settings?.configPath) return;
    setOpenError(null);
    try {
      await runtime.openPath(settings.configPath);
    } catch (cause) {
      setOpenError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    // The dialog is the outermost Escape layer: a nested editor that opens
    // later takes the key first, so dismissing it never tears down the
    // dialog around it. Cards hold unsaved drafts (agent models, the
    // default preset), so a stray press on the backdrop does not close it.
    <Dialog
      className={styles.dialog}
      backdropClassName={styles.backdrop}
      labelledBy="settings-dialog-title"
      onClose={onClose}
      returnFocus={returnFocus}
    >
      <header className={styles.header}>
        <h1 id="settings-dialog-title">{t("settings.title", "Settings")}</h1>
        <div className={styles.headerActions}>
          <label className={styles.scope}>
            {t("settings.writeTo", "Write to")}
            <select
              value={effectiveScope}
              onChange={(event) =>
                setScope(event.target.value as ConfigScope)
              }
            >
              <option value="user">{configScopeLabel("user", t)}</option>
              <option value="project" disabled={!canWriteProject}>
                {configScopeLabel("project", t)}
              </option>
            </select>
          </label>
          <button
            className={styles.documentAction}
            type="button"
            disabled={!settings?.configPath}
            title={settings?.configPath ?? undefined}
            onClick={() => void openConfigFile()}
          >
            <FileText size={14} />
            {runtime.host?.nativeOpen === false ? t("settings.copyConfigPath", "Copy configuration path") : t("settings.openConfig", "Open configuration file")}
          </button>
          <button
            className={styles.close}
            type="button"
            aria-label={t("settings.close", "Close settings")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </header>
      {openError ? <p className={styles.openError}>{openError}</p> : null}
      <div className={styles.body}>
        <nav
          className={styles.rail}
          aria-label={t("settings.sectionsNav", "Settings sections")}
        >
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.id} className={styles.railGroup}>
              <p className={styles.railGroupLabel}>
                {t(group.labelKey, group.label)}
              </p>
              {settingsSectionsForGroup(group.id).map((section) => {
                const Icon = section.icon;
                return (
                  <button
                    key={section.id}
                    type="button"
                    className={styles.railButton}
                    data-active={section.id === active.id}
                    onClick={() => setActiveId(section.id)}
                  >
                    <Icon size={16} />
                    {t(section.labelKey, section.label)}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div className={styles.content}>
          <ActiveSection
            runtime={runtime}
            telemetryClient={telemetryClient}
            project={project}
            settings={settings}
            busy={busy}
            scope={effectiveScope}
            onCreateSkill={onCreateSkill}
            onRefresh={onRefresh}
            onUpdate={onUpdate}
          />
        </div>
      </div>
    </Dialog>
  );
}
