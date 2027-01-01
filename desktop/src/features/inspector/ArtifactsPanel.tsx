import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  Artifact,
  Turn,
  WorkflowRun,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { PlanningArtifactsSection } from "../plan/PlanningArtifactsSection";
import { InspectorEmpty } from "./InspectorEmpty";
import { ArtifactPreview } from "./ArtifactPreview";
import { BrowserProofPanel } from "./BrowserProofPanel";
import {
  groupArtifactsByTurn,
  mergeArtifacts,
  shortenId,
  type ArtifactTurnGroup,
} from "./artifactMedia";
import { formatBytes } from "./inspectorFormat";
import styles from "./Inspector.module.css";

interface ArtifactsPanelProps {
  runtime: ClientRuntime;
  workflow: WorkflowRun | null;
  artifacts: Artifact[];
  threadId?: string | null;
  turns?: Turn[];
}

function groupDomId(key: string): string {
  return `artifact-group-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/**
 * Artifacts grouped by the turn that produced them, newest first. Groups
 * collapse independently; Refresh re-reads `artifact/list` and merges new
 * rows in place, so scroll position, collapsed groups and the open preview
 * all survive it.
 */
export function ArtifactsPanel({
  runtime,
  workflow,
  artifacts,
  threadId = null,
  turns = [],
}: ArtifactsPanelProps) {
  const { t } = useTranslation();
  const [items, setItems] = useState<Artifact[]>(() =>
    mergeArtifacts([], artifacts),
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  // The thread stream is live: rows it delivers are merged without dropping
  // anything a manual refresh already fetched.
  useEffect(() => {
    setItems((current) => mergeArtifacts(current, artifacts));
  }, [artifacts]);

  const selected = items.find((artifact) => artifact.id === selectedId) ?? null;
  const groups = useMemo(() => groupArtifactsByTurn(items), [items]);
  const turnById = useMemo(
    () => new Map(turns.map((turn) => [turn.id, turn])),
    [turns],
  );

  const toggleGroup = (key: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      if (threadId) {
        const response = await runtime.request("artifact/list", { threadId });
        setItems((current) => mergeArtifacts(current, response.artifacts));
      } else {
        setItems((current) => mergeArtifacts(current, artifacts));
      }
    } catch (cause: unknown) {
      setRefreshError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRefreshing(false);
    }
  };

  const groupLabel = (group: ArtifactTurnGroup): string => {
    if (group.turnId) {
      const turn = turnById.get(group.turnId);
      return turn
        ? t("inspector.artifacts.turnOrdinal", "Turn {{turn}}", {
            turn: turn.ordinal,
          })
        : t("inspector.artifacts.turnShort", "Turn {{id}}", {
            id: shortenId(group.turnId),
          });
    }
    if (group.workflowRunId) {
      return t("inspector.artifacts.workflowGroup", "Workflow outputs");
    }
    return t("inspector.artifacts.unassigned", "Unassigned");
  };

  return (
    <div
      className={styles.content}
      data-testid="artifacts-panel"
      data-artifact-count={items.length}
    >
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
        <div className={styles.headingActions}>
          {workflow ? (
            <span className={styles.runStatus} data-status={workflow.status}>
              {workflow.status}
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={refreshing}
          >
            <RefreshCw size={13} aria-hidden="true" />{" "}
            {refreshing
              ? t("inspector.artifacts.refreshing", "Refreshing…")
              : t("inspector.artifacts.refresh", "Refresh")}
          </button>
        </div>
      </div>
      {workflow?.errorMessage ? (
        <p className={styles.panelError}>{workflow.errorMessage}</p>
      ) : null}
      {refreshError ? (
        <p className={styles.panelError} role="alert">
          {refreshError}
        </p>
      ) : null}
      {groups.length ? (
        <div className={styles.artifactGroups}>
          {groups.map((group) => {
            const label = groupLabel(group);
            const open = !collapsed.has(group.key);
            return (
              <section
                key={group.key}
                className={styles.artifactGroup}
                aria-label={label}
              >
                <button
                  type="button"
                  className={styles.artifactGroupHeader}
                  aria-expanded={open}
                  aria-controls={groupDomId(group.key)}
                  onClick={() => toggleGroup(group.key)}
                >
                  {open ? (
                    <ChevronDown size={14} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" />
                  )}
                  <strong>{label}</strong>
                  <small>
                    {t("inspector.artifacts.groupCount", "{{count}}", {
                      count: group.artifacts.length,
                    })}
                  </small>
                </button>
                <div
                  id={groupDomId(group.key)}
                  hidden={!open}
                  className={styles.artifactGroupBody}
                >
                  <div className={styles.artifactList}>
                    {group.artifacts.map((artifact) => (
                      <button
                        type="button"
                        key={artifact.id}
                        data-active={selectedId === artifact.id}
                        onClick={() =>
                          setSelectedId((current) =>
                            current === artifact.id ? null : artifact.id,
                          )
                        }
                      >
                        <span>{artifact.kind}</span>
                        <strong title={artifact.name}>{artifact.name}</strong>
                        <small>{formatBytes(artifact.byteSize)}</small>
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            );
          })}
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
          onClose={() => setSelectedId(null)}
        />
      ) : null}
      <BrowserProofPanel runtime={runtime} />
      <PlanningArtifactsSection />
    </div>
  );
}
