import { ArrowRight, FolderOpen, Network, Settings2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import styles from "./OnboardingLaunchpad.module.css";

interface OnboardingLaunchpadProps {
  hasConfiguredModel?: boolean;
  onOpenProject(): void;
  onConfigureModel(): void;
  onOpenControlPlane(): void;
}

export function OnboardingLaunchpad({
  hasConfiguredModel = true,
  onOpenProject,
  onConfigureModel,
  onOpenControlPlane,
}: OnboardingLaunchpadProps) {
  const { t } = useTranslation();

  const openFolderButton = (
    <button
      key="open-folder"
      className={hasConfiguredModel ? styles.primary : styles.secondary}
      type="button"
      onClick={onOpenProject}
    >
      <FolderOpen size={16} />
      {t("app.start.openFolder", "Open project folder")}
    </button>
  );

  const configureModelButton = (
    <button
      key="configure-model"
      className={hasConfiguredModel ? styles.secondary : styles.primary}
      type="button"
      onClick={onConfigureModel}
    >
      <Settings2 size={16} />
      {t("app.start.configureModel", "Configure model / Ollama")}
    </button>
  );

  return (
    <div className={styles.launchpad}>
      <span className={styles.mark} aria-hidden="true">D</span>
      <p className={styles.eyebrow}>{t("app.start.eyebrow", "Local coding agent")}</p>
      <h2>
        {hasConfiguredModel
          ? t("app.start.title", "Open a folder to begin.")
          : t("app.start.connectModelTitle", "Connect a model or Ollama to begin.")}
      </h2>
      <p className={styles.intro}>
        {hasConfiguredModel
          ? t(
              "app.start.body",
              "Continue the same Sessions from Dirgha CLI, with tools, approvals, changes, and tests kept in one local workspace.",
            )
          : t(
              "app.start.connectModelBody",
              "Add an API key or connect local Ollama first so your prompts can run. Workspaces, approvals, and signed traces stay local.",
            )}
      </p>
      <div className={styles.actions}>
        {hasConfiguredModel
          ? [openFolderButton, configureModelButton]
          : [configureModelButton, openFolderButton]}
        <button className={styles.secondary} type="button" onClick={onOpenControlPlane}>
          <Network size={16} />
          {t("app.start.controlPlane", "Control plane & receipts")}
          <ArrowRight size={14} />
        </button>
      </div>
      <ol className={styles.readiness} aria-label={t("app.start.readiness", "Getting ready")}>
        {hasConfiguredModel ? (
          <>
            <li><span>1</span>{t("app.start.step.project", "Pick project folder")}</li>
            <li><span>2</span>{t("app.start.step.model", "Connect model key or local Ollama")}</li>
          </>
        ) : (
          <>
            <li><span>1</span>{t("app.start.step.model", "Connect model key or local Ollama")}</li>
            <li><span>2</span>{t("app.start.step.project", "Pick project folder")}</li>
          </>
        )}
        <li><span>3</span>{t("app.start.step.trace", "Gate tool calls & inspect traces")}</li>
      </ol>
      <p className={styles.note}>{t("app.start.note", "Local runtime · shared Session history")}</p>
    </div>
  );
}
