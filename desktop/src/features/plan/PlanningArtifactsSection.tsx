import { useEffect, useState } from "react";

import { PlanningArtifactsPanel } from "./PlanningArtifactsPanel";
import type { PlanningArtifact } from "./planningArtifacts";
import {
  loadPlanningArtifacts,
  savePlanningArtifacts,
  type PlanningArtifactStorage,
} from "./planningArtifactStore";

function localStore(): PlanningArtifactStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Save an exported Markdown document as a local file (no cloud handoff). */
export function downloadMarkdown(markdown: string, filename: string): void {
  const href = URL.createObjectURL(
    new Blob([markdown], { type: "text/markdown" }),
  );
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.click();
  URL.revokeObjectURL(href);
}

/**
 * The shell's planning-artifacts mount: loads the typed artifacts from local
 * storage, keeps them in sync on every change and renders the panel.
 */
export function PlanningArtifactsSection() {
  const [artifacts, setArtifacts] = useState<PlanningArtifact[]>(() =>
    loadPlanningArtifacts(localStore()),
  );

  useEffect(() => {
    savePlanningArtifacts(localStore(), artifacts);
  }, [artifacts]);

  return (
    <PlanningArtifactsPanel
      artifacts={artifacts}
      now={() => new Date().toISOString()}
      onChange={setArtifacts}
      onExport={(markdown) => downloadMarkdown(markdown, "planning-artifacts.md")}
    />
  );
}
