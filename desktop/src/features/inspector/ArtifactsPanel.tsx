import { useTranslation } from "react-i18next";

import type {
  Artifact,
  WorkflowRun,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { InspectorEmpty } from "./InspectorEmpty";
import { ArtifactPreview } from "./ArtifactPreview";
import { formatBytes } from "./inspectorFormat";
import styles from "./Inspector.module.css";

interface ArtifactsPanelProps {
  runtime: ClientRuntime;
  workflow: WorkflowRun | null;
  artifacts: Artifact[];
  selectedId: string | null;
  onSelectedArtifactChange(artifactId: string | null): void;
}

export function ArtifactsPanel({
  runtime,
  workflow,
  artifacts,
  selectedId,
  onSelectedArtifactChange,
}: ArtifactsPanelProps) {
  const { t } = useTranslation();
  const selected = artifacts.find((a) => a.id === selectedId) ?? null;

  return (
    <div className={styles.content}>
      <div className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>
            {t("inspector.artifacts.eyebrow", "Workflow outputs")}
          </p>
          <h2>
            {workflow
              ? t("inspector.artifacts.attempt", "Attempt {{attempt}}", {
                  attempt: workflow.attempt,
                })
              : t("inspector.artifacts.title", "Artifacts")}
          </h2>
        </div>
        {workflow ? (
          <span className={styles.runStatus} data-status={workflow.status}>
            {workflow.status}
          </span>
        ) : null}
      </div>
      {workflow?.errorMessage ? (
        <p className={styles.panelError}>{workflow.errorMessage}</p>
      ) : null}
      {artifacts.length ? (
        <div className={styles.artifactList}>
          {artifacts.map((artifact) => (
            <button
              type="button"
              key={artifact.id}
              data-active={selectedId === artifact.id}
              onClick={() =>
                onSelectedArtifactChange(
                  selectedId === artifact.id ? null : artifact.id,
                )
              }
            >
              <span>{artifact.kind}</span>
              <strong>{artifact.name}</strong>
              <small>{formatBytes(artifact.byteSize)}</small>
            </button>
          ))}
        </div>
      ) : (
        <InspectorEmpty
          label={t(
            "inspector.artifacts.empty",
            "Verified workflow outputs will appear here.",
          )}
          compact
        />
      )}
      {selected ? (
        <ArtifactPreview
          key={selected.id}
          runtime={runtime}
          artifact={selected}
          onClose={() => onSelectedArtifactChange(null)}
        />
      ) : null}
    </div>
  );
}
