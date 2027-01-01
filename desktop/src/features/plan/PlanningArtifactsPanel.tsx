import { useTranslation } from "react-i18next";

import {
  exportPlanningArtifactsMarkdown,
  planningArtifactMarkdown,
  restorePlanningArtifactVersion,
  updatePlanningArtifact,
  type PlanningArtifact,
  type PlanningArtifactStatus,
} from "./planningArtifacts";
import styles from "./PlanningArtifactsPanel.module.css";

const STATUSES: readonly PlanningArtifactStatus[] = [
  "todo",
  "in_progress",
  "done",
];

/**
 * The planning-artifact list: typed documents with their status, version
 * history (provenance + restore) and Markdown export. Presentational — the
 * owner keeps the list and receives the next one through `onChange`.
 */
export function PlanningArtifactsPanel({
  artifacts,
  now,
  onChange,
  onExport,
}: {
  artifacts: readonly PlanningArtifact[];
  /** Injected clock so version timestamps are deterministic in tests. */
  now: () => string;
  onChange(next: PlanningArtifact[]): void;
  onExport?(markdown: string): void;
}) {
  const { t } = useTranslation();
  const replace = (update: PlanningArtifact) =>
    onChange(
      artifacts.map((artifact) =>
        artifact.id === update.id ? update : artifact,
      ),
    );

  if (!artifacts.length) {
    return (
      <p className={styles.empty}>
        {t(
          "plan.artifacts.empty",
          "No planning artifacts yet. A plan, ticket or review written by the agent appears here.",
        )}
      </p>
    );
  }

  return (
    <section
      className={styles.panel}
      aria-label={t("plan.artifacts.label", "Planning artifacts")}
    >
      <header className={styles.header}>
        <h2>
          {t("plan.artifacts.title", "Planning artifacts ({{count}})", {
            count: artifacts.length,
          })}
        </h2>
        <button
          type="button"
          onClick={() =>
            onExport?.(exportPlanningArtifactsMarkdown(artifacts))
          }
        >
          {t("plan.artifacts.exportAll", "Export all as Markdown")}
        </button>
      </header>
      <ul className={styles.list}>
        {artifacts.map((artifact) => (
          <li key={artifact.id} className={styles.card} data-kind={artifact.kind}>
            <div className={styles.cardHead}>
              <span className={styles.kind}>{artifact.kind}</span>
              <strong>{artifact.title}</strong>
              <label className={styles.status}>
                <span className={styles.srOnly}>
                  {t("plan.artifacts.statusLabel", "Status for {{title}}", {
                    title: artifact.title,
                  })}
                </span>
                <select
                  value={artifact.status}
                  onChange={(event) =>
                    replace(
                      updatePlanningArtifact(
                        artifact,
                        {
                          status: event.target.value as PlanningArtifactStatus,
                        },
                        "user",
                        now(),
                      ),
                    )
                  }
                >
                  {STATUSES.map((status) => (
                    <option key={status} value={status}>
                      {status}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() => onExport?.(planningArtifactMarkdown(artifact))}
              >
                {t("plan.artifacts.export", "Export")}
              </button>
            </div>
            {artifact.body ? <p className={styles.body}>{artifact.body}</p> : null}
            <details className={styles.versions}>
              <summary>
                {t("plan.artifacts.versions", "Version history ({{count}})", {
                  count: artifact.versions.length,
                })}
              </summary>
              <ol>
                {artifact.versions.map((version) => (
                  <li key={version.version}>
                    <span>v{version.version}</span>
                    <span>{version.provenance}</span>
                    <span>{version.at}</span>
                    {version.version <
                    artifact.versions[artifact.versions.length - 1]!.version ? (
                      <button
                        type="button"
                        onClick={() =>
                          replace(
                            restorePlanningArtifactVersion(
                              artifact,
                              version.version,
                              now(),
                            ),
                          )
                        }
                      >
                        {t("plan.artifacts.restore", "Restore v{{version}}", {
                          version: version.version,
                        })}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ol>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
