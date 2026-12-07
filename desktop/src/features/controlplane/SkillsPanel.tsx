import { RefreshCw, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  SKILL_SCAN_FINDINGS_CAP,
  skillScanAt,
  skillScanError,
  skillScanFindingText,
  skillScanFindings,
  skillScanLabel,
  skillScanState,
  skillScanTruncated,
  type SkillScanState,
} from "../extensions/skillPresentation";
import type { SkillDto } from "./controlPlaneContract";
import type { SkillsState } from "./useControlPlane";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./ControlPlane.module.css";

interface SkillsPanelProps {
  state: SkillsState;
}

/** Mirrors the schedules truncation: the full trigger stays in the title. */
function truncateTrigger(trigger: string): string {
  return trigger.length > 48 ? `${trigger.slice(0, 48)}…` : trigger;
}

function scanTone(state: SkillScanState | null): string {
  switch (state) {
    case "clean":
      return "approved";
    case "findings":
      return "escalate";
    case "error":
      return "refused";
    default:
      return "neutral";
  }
}

export function SkillsPanel({ state }: SkillsPanelProps) {
  const { t } = useTranslation();

  /** A null or unreadable time means the server has recorded no scan for it. */
  const formatScannedAt = (skill: SkillDto): string => {
    const at = skillScanAt(skill);
    if (!at) return t("controlPlane.skills.notScannedYet", "not scanned yet");
    const date = new Date(at);
    return Number.isNaN(date.getTime())
      ? t("controlPlane.skills.notScannedYet", "not scanned yet")
      : date.toLocaleString();
  };

  if (state.loading && !state.loaded) {
    return (
      <p className={styles.loading} role="status">
        {t("controlPlane.skills.loading", "Loading skills…")}
      </p>
    );
  }

  if (state.error && !state.loaded) {
    return (
      <div className={styles.failure} role="alert">
        <h2>{t("controlPlane.skills.unreachableTitle", "Skills are unavailable")}</h2>
        <p>{state.error.message}</p>
        <button className={page.secondaryButton} type="button" onClick={state.reload}>
          <RefreshCw size={14} />
          {t("controlPlane.retry", "Try again")}
        </button>
      </div>
    );
  }

  if (!state.loaded) {
    return (
      <div className={styles.emptyState}>
        <Sparkles size={22} strokeWidth={1.6} />
        <h2>{t("controlPlane.skills.notConnectedTitle", "Skills need a control plane connection")}</h2>
        <p>
          {t(
            "controlPlane.skills.notConnectedBody",
            "Skills are stored by the control plane for a workspace, so there are none to show while this window is not connected. Connect above to list them and scan them.",
          )}
        </p>
      </div>
    );
  }

  return (
    <div className={styles.skills}>
      <div className={styles.skillsHead}>
        <h2>{t("controlPlane.skills.title", "Skills")}</h2>
        <span className={styles.badge} data-tone="approved">
          {t("controlPlane.skills.count", "{{count}} stored", { count: state.skills.length })}
        </span>
        <button
          className={page.secondaryButton}
          type="button"
          onClick={state.reload}
          disabled={state.loading}
        >
          <RefreshCw size={14} />
          {state.loading
            ? t("controlPlane.skills.refreshing", "Refreshing…")
            : t("controlPlane.skills.refresh", "Refresh skills")}
        </button>
      </div>
      <p className={styles.dim}>
        {t(
          "controlPlane.skills.storedNote",
          "Stored in the control plane for this workspace. Scan now asks the server to scan the skill and records its verdict here; if no scanner is configured on the server, the server's message is shown as-is.",
        )}
      </p>
      {state.actionError ? (
        <p className={page.errorBanner} role="alert">
          {state.actionError.message}
        </p>
      ) : null}

      {state.skills.length === 0 ? (
        <div className={styles.emptyState}>
          <Sparkles size={22} strokeWidth={1.6} />
          <h2>{t("controlPlane.skills.emptyTitle", "No skills stored yet")}</h2>
          <p>
            {t(
              "controlPlane.skills.emptyBody",
              "Store a skill for this workspace and it will appear here, ready to scan. Scanning checks the stored skill on the server and records the verdict, findings, and time shown in each row.",
            )}
          </p>
        </div>
      ) : (
        <div className={styles.skillTableWrap} tabIndex={0}>
          <table className={styles.skillTable}>
            <thead>
              <tr>
                <th>{t("controlPlane.skills.col.name", "Name")}</th>
                <th>{t("controlPlane.skills.col.trigger", "Trigger")}</th>
                <th>{t("controlPlane.skills.col.enabled", "Enabled")}</th>
                <th>{t("controlPlane.skills.col.scan", "Scan")}</th>
                <th>{t("controlPlane.skills.col.scannedAt", "Scanned")}</th>
                <th>{t("controlPlane.skills.col.actions", "Actions")}</th>
              </tr>
            </thead>
            <tbody>
              {state.skills.map((skill) => {
                const scanState = skillScanState(skill);
                const scanLabel = skillScanLabel(skill, t);
                const findings = skillScanFindings(skill);
                const scanError = skillScanError(skill);
                const scanning = state.scanningIds.has(skill.id);
                return (
                  <tr key={skill.id}>
                    <td>{skill.name}</td>
                    <td title={skill.trigger}>
                      <code>{truncateTrigger(skill.trigger)}</code>
                    </td>
                    <td>
                      <span className={styles.badge} data-tone={skill.enabled ? "approved" : "neutral"}>
                        {skill.enabled
                          ? t("controlPlane.skills.enabled", "Enabled")
                          : t("controlPlane.skills.disabled", "Disabled")}
                      </span>
                    </td>
                    <td>
                      {scanLabel ? (
                        <span className={styles.badge} data-tone={scanTone(scanState)}>
                          {scanLabel}
                        </span>
                      ) : null}
                      {scanError ? <p className={styles.scanError}>{scanError}</p> : null}
                      {findings.length ? (
                        <details className={styles.findings}>
                          <summary>
                            {t("skills.scan.findingsSummary", "{{count}} scan finding(s)", {
                              count: findings.length,
                            })}
                          </summary>
                          <ul className={styles.findingsList}>
                            {findings
                              .slice(0, SKILL_SCAN_FINDINGS_CAP)
                              .map((finding, index) => (
                                <li key={`${finding.ruleId}-${finding.file}-${finding.line}-${index}`}>
                                  {skillScanFindingText(finding)}
                                </li>
                              ))}
                          </ul>
                          {findings.length > SKILL_SCAN_FINDINGS_CAP ? (
                            <p className={styles.dim}>
                              {t(
                                "skills.scan.findingsShown",
                                "Showing the first {{shown}} of {{total}} findings.",
                                { shown: SKILL_SCAN_FINDINGS_CAP, total: findings.length },
                              )}
                            </p>
                          ) : null}
                          {skillScanTruncated(skill) ? (
                            <p className={styles.dim}>
                              {t("skills.scan.truncated", "The scanner truncated the findings list.")}
                            </p>
                          ) : null}
                        </details>
                      ) : null}
                    </td>
                    <td>{formatScannedAt(skill)}</td>
                    <td>
                      <button
                        className={page.secondaryButton}
                        type="button"
                        disabled={scanning}
                        onClick={() => void state.scan(skill)}
                      >
                        {scanning
                          ? t("controlPlane.skills.scanning", "Scanning…")
                          : t("controlPlane.skills.scanNow", "Scan now")}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
