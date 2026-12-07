import { useTranslation } from "react-i18next";

import type { Artifact } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { ArtifactPreview } from "./ArtifactPreview";
import { InspectorEmpty } from "./InspectorEmpty";
import styles from "./Inspector.module.css";

interface PreviewPanelProps {
  runtime: ClientRuntime;
  artifact: Artifact | null;
  onClosePreview(): void;
  onOpenArtifacts(): void;
}

export function PreviewPanel({
  runtime,
  artifact,
  onClosePreview,
  onOpenArtifacts,
}: PreviewPanelProps) {
  const { t } = useTranslation();

  return (
    <div className={styles.content}>
      <p className={styles.eyebrow}>
        {t("inspector.preview.eyebrow", "Selected artifact")}
      </p>
      <h2>
        {artifact
          ? artifact.name
          : t("inspector.preview.title", "Preview")}
      </h2>
      {artifact ? (
        <ArtifactPreview
          key={artifact.id}
          runtime={runtime}
          artifact={artifact}
          onClose={onClosePreview}
        />
      ) : (
        <>
          <InspectorEmpty
            label={t(
              "inspector.preview.empty",
              "Select an artifact in Artifacts to preview it here.",
            )}
            compact
          />
          <button
            className={styles.outlinedAction}
            type="button"
            onClick={onOpenArtifacts}
          >
            {t("inspector.preview.openArtifacts", "Open artifacts")}
          </button>
        </>
      )}
    </div>
  );
}
