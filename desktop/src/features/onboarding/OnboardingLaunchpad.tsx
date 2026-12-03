import { ArrowRight, FolderOpen, Network, Settings2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import styles from "./OnboardingLaunchpad.module.css";

interface OnboardingLaunchpadProps {
  onOpenProject(): void;
  onConfigureModel(): void;
  onOpenControlPlane(): void;
}

export function OnboardingLaunchpad({
  onOpenProject,
  onConfigureModel,
  onOpenControlPlane,
}: OnboardingLaunchpadProps) {
  const { t } = useTranslation();

  return (
    <div className={styles.launchpad}>
      <p className={styles.eyebrow}>{t("app.start.eyebrow", "Local coding agent")}</p>
      <h2>{t("app.start.title", "Open a folder to begin.")}</h2>
      <p className={styles.intro}>
        {t(
          "app.start.body",
          "Continue the same Sessions from Dirgha CLI, with tools, approvals, changes, and tests kept in one local workspace.",
        )}
      </p>
      <div className={styles.actions}>
        <button className={styles.primary} type="button" onClick={onOpenProject}>
          <FolderOpen size={16} />
          {t("app.start.openFolder", "Open project folder")}
        </button>
        <button className={styles.secondary} type="button" onClick={onConfigureModel}>
          <Settings2 size={16} />
          {t("app.start.configureModel", "Configure model / Ollama")}
        </button>
        <button className={styles.secondary} type="button" onClick={onOpenControlPlane}>
          <Network size={16} />
          {t("app.start.controlPlane", "Control plane & receipts")}
          <ArrowRight size={14} />
        </button>
      </div>
      <ol className={styles.readiness} aria-label={t("app.start.readiness", "Getting ready")}>
        <li><span>1</span>{t("app.start.step.project", "Pick project folder")}</li>
        <li><span>2</span>{t("app.start.step.model", "Connect model key or local Ollama")}</li>
        <li><span>3</span>{t("app.start.step.trace", "Gate tool calls & inspect traces")}</li>
      </ol>
      <p className={styles.note}>{t("app.start.note", "Local runtime · shared Session history")}</p>
    </div>
  );
}
