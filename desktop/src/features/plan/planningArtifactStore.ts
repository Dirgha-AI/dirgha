/**
 * Local persistence for typed planning artifacts.
 *
 * Best effort, like the plan-review store: a full or unavailable storage
 * never breaks the surface, and a stored record is only trusted after it
 * passes `parsePlanningArtifacts` (kind, status and version shape).
 */

import {
  createPlanningArtifact,
  type PlanningArtifact,
  type PlanningArtifactKind,
  type PlanningArtifactStatus,
  type PlanningArtifactVersion,
  type ArtifactProvenance,
} from "./planningArtifacts";

export interface PlanningArtifactStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const PLANNING_ARTIFACTS_STORAGE_KEY = "dirgha.planningArtifacts.v1";

const KINDS: readonly PlanningArtifactKind[] = [
  "spec",
  "ticket",
  "story",
  "review",
];
const STATUSES: readonly PlanningArtifactStatus[] = [
  "todo",
  "in_progress",
  "done",
];
const PROVENANCES: readonly ArtifactProvenance[] = [
  "agent",
  "agents",
  "user",
  "external",
  "restored",
];

function isVersion(value: unknown): value is PlanningArtifactVersion {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.version === "number" &&
    typeof entry.title === "string" &&
    typeof entry.body === "string" &&
    STATUSES.includes(entry.status as PlanningArtifactStatus) &&
    PROVENANCES.includes(entry.provenance as ArtifactProvenance) &&
    typeof entry.at === "string"
  );
}

function isArtifact(value: unknown): value is PlanningArtifact {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    KINDS.includes(entry.kind as PlanningArtifactKind) &&
    (entry.parentId === null || typeof entry.parentId === "string") &&
    typeof entry.title === "string" &&
    typeof entry.body === "string" &&
    STATUSES.includes(entry.status as PlanningArtifactStatus) &&
    typeof entry.createdAt === "string" &&
    typeof entry.updatedAt === "string" &&
    Array.isArray(entry.versions) &&
    entry.versions.length > 0 &&
    entry.versions.every(isVersion)
  );
}

/** Parse a stored list; malformed entries are dropped, never guessed at. */
export function parsePlanningArtifacts(raw: string | null): PlanningArtifact[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isArtifact);
  } catch {
    return [];
  }
}

export function loadPlanningArtifacts(
  storage: PlanningArtifactStorage | null | undefined,
): PlanningArtifact[] {
  if (!storage) return [];
  try {
    return parsePlanningArtifacts(storage.getItem(PLANNING_ARTIFACTS_STORAGE_KEY));
  } catch {
    return [];
  }
}

export function savePlanningArtifacts(
  storage: PlanningArtifactStorage | null | undefined,
  artifacts: readonly PlanningArtifact[],
): void {
  if (!storage) return;
  try {
    storage.setItem(PLANNING_ARTIFACTS_STORAGE_KEY, JSON.stringify(artifacts));
  } catch {
    // A full or unavailable store must not break planning.
  }
}

/** A fresh artifact from a blank form, its id minted from the time. */
export function draftPlanningArtifact(input: {
  kind: PlanningArtifactKind;
  title: string;
  parentId?: string | null;
  now: string;
  id?: string;
}): PlanningArtifact {
  return createPlanningArtifact({
    id: input.id ?? `plan-${input.now.replace(/\W/g, "")}`,
    kind: input.kind,
    title: input.title,
    parentId: input.parentId ?? null,
    at: input.now,
  });
}
