/**
 * Typed planning artifacts with version history and Markdown export (Traycer
 * parity: typed Spec / Ticket / Story / Review documents, provenance-labelled
 * versions with restore, per-document and bundle Markdown export).
 *
 * Pure and DOM-free so the rules — what a version records, what a restore
 * means, how a ticket nests — are testable without a browser.
 */

export type PlanningArtifactKind = "spec" | "ticket" | "story" | "review";

export type PlanningArtifactStatus = "todo" | "in_progress" | "done";

/** Who changed the document, in the words the version list shows. */
export type ArtifactProvenance =
  | "agent"
  | "agents"
  | "user"
  | "external"
  | "restored";

export interface PlanningArtifactVersion {
  version: number;
  title: string;
  body: string;
  status: PlanningArtifactStatus;
  provenance: ArtifactProvenance;
  at: string;
}

export interface PlanningArtifact {
  id: string;
  kind: PlanningArtifactKind;
  /** A ticket or story may nest under a spec or epic (parent id). */
  parentId: string | null;
  title: string;
  body: string;
  status: PlanningArtifactStatus;
  createdAt: string;
  updatedAt: string;
  /** Oldest first; the last entry is the current document. */
  versions: PlanningArtifactVersion[];
}

export interface CreateArtifactInput {
  id: string;
  kind: PlanningArtifactKind;
  title: string;
  body?: string;
  parentId?: string | null;
  status?: PlanningArtifactStatus;
  provenance?: ArtifactProvenance;
  at: string;
}

export function createPlanningArtifact(
  input: CreateArtifactInput,
): PlanningArtifact {
  const body = input.body ?? "";
  const status = input.status ?? "todo";
  return {
    id: input.id,
    kind: input.kind,
    parentId: input.parentId ?? null,
    title: input.title,
    body,
    status,
    createdAt: input.at,
    updatedAt: input.at,
    versions: [
      {
        version: 1,
        title: input.title,
        body,
        status,
        provenance: input.provenance ?? "agent",
        at: input.at,
      },
    ],
  };
}

export interface UpdateArtifactPatch {
  title?: string;
  body?: string;
  status?: PlanningArtifactStatus;
}

/** Append a version only when something actually changed. */
export function updatePlanningArtifact(
  artifact: PlanningArtifact,
  patch: UpdateArtifactPatch,
  provenance: ArtifactProvenance,
  at: string,
): PlanningArtifact {
  const title = patch.title ?? artifact.title;
  const body = patch.body ?? artifact.body;
  const status = patch.status ?? artifact.status;
  if (
    title === artifact.title &&
    body === artifact.body &&
    status === artifact.status
  ) {
    return artifact;
  }
  const last = artifact.versions[artifact.versions.length - 1];
  return {
    ...artifact,
    title,
    body,
    status,
    updatedAt: at,
    versions: [
      ...artifact.versions,
      {
        version: (last?.version ?? 0) + 1,
        title,
        body,
        status,
        provenance,
        at,
      },
    ],
  };
}

/** Restore an earlier version by appending it back as a new "restored" one. */
export function restorePlanningArtifactVersion(
  artifact: PlanningArtifact,
  version: number,
  at: string,
): PlanningArtifact {
  const target = artifact.versions.find((entry) => entry.version === version);
  if (!target) return artifact;
  const last = artifact.versions[artifact.versions.length - 1];
  return {
    ...artifact,
    title: target.title,
    body: target.body,
    status: target.status,
    updatedAt: at,
    versions: [
      ...artifact.versions,
      {
        version: (last?.version ?? 0) + 1,
        title: target.title,
        body: target.body,
        status: target.status,
        provenance: "restored",
        at,
      },
    ],
  };
}

/** One document as Markdown with front matter (kind, status, version, parent). */
export function planningArtifactMarkdown(artifact: PlanningArtifact): string {
  const lines = [
    "---",
    `id: ${artifact.id}`,
    `kind: ${artifact.kind}`,
    `status: ${artifact.status}`,
    `version: ${artifact.versions[artifact.versions.length - 1]?.version ?? 1}`,
    `parent: ${artifact.parentId ?? ""}`,
    `updated_at: ${artifact.updatedAt}`,
    "---",
    "",
    `# ${artifact.title}`,
    "",
    artifact.body,
    "",
  ];
  return lines.join("\n");
}

/**
 * A whole plan as one Markdown document: parents first, each child nested
 * under its parent by heading depth. Orphaned children still export.
 */
export function exportPlanningArtifactsMarkdown(
  artifacts: readonly PlanningArtifact[],
): string {
  const byParent = new Map<string | null, PlanningArtifact[]>();
  for (const artifact of artifacts) {
    const list = byParent.get(artifact.parentId) ?? [];
    list.push(artifact);
    byParent.set(artifact.parentId, list);
  }
  const known = new Set(artifacts.map((artifact) => artifact.id));
  const roots = artifacts.filter(
    (artifact) => !artifact.parentId || !known.has(artifact.parentId),
  );
  const sections: string[] = [];
  const visit = (artifact: PlanningArtifact, depth: number) => {
    sections.push(
      planningArtifactMarkdown(artifact).replace(/^# /m, `${"#".repeat(depth)} `),
    );
    for (const child of byParent.get(artifact.id) ?? []) {
      visit(child, Math.min(depth + 1, 6));
    }
  };
  for (const root of roots) visit(root, 1);
  return sections.join("\n");
}

