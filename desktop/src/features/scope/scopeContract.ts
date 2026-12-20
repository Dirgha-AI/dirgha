/**
 * The desktop scope: organization → project → workspace.
 *
 * Two of the three levels are real today and come from two different places:
 *
 * - **Organization** is the control-plane account (`/api/v1/auth/me`). The
 *   control plane has no organization entity yet, so the account is the
 *   organization and this module says so rather than inventing a hierarchy.
 * - **Project** is the local Dirgha project (the folder the app-server owns).
 * - **Workspace** is a membership on that control plane (`/api/v1/workspaces`,
 *   read through `/api/v1/auth/me`). With no connection there is no workspace,
 *   and the UI states that instead of fabricating one.
 *
 * A selection is remembered per workspace so returning to a workspace returns
 * to the project that was in scope there.
 */

export type ScopePhase =
  | "unconfigured"
  | "connecting"
  | "ready"
  | "offline"
  | "unauthorized"
  | "error";

export interface ScopeOrganization {
  id: string;
  name: string;
  /** Enough to tell two accounts apart, never a secret. */
  detail: string;
}

export interface ScopeWorkspace {
  id: string;
  name: string;
  slug: string;
}

export type ScopeLevel = "organization" | "project" | "workspace";

/** The order the selector reads in, and the order Left/Right moves through. */
export const SCOPE_LEVELS: readonly ScopeLevel[] = [
  "organization",
  "project",
  "workspace",
];

/** One line in a level list, independent of where it came from. */
export interface ScopeOptionLike {
  id: string;
  label: string;
  detail: string | null;
}

export interface ScopeSnapshot {
  organization: ScopeOrganization;
  workspaces: ScopeWorkspace[];
}

export interface ScopeSelection {
  organizationId: string | null;
  projectId: string | null;
  workspaceId: string | null;
}

/** The organization shown when no control plane could be read. Not a fake
 * account: the id is clearly local and the copy says "local only". */
export const LOCAL_ORGANIZATION: ScopeOrganization = {
  id: "local",
  name: "Local",
  detail: "No control plane connection",
};

/** The settings bucket used before a workspace is chosen, or offline. */
export const LOCAL_WORKSPACE_KEY = "local";

export const EMPTY_SELECTION: ScopeSelection = {
  organizationId: null,
  projectId: null,
  workspaceId: null,
};

/** A workspace id, or the shared local bucket when there is none. */
export function scopeWorkspaceKey(workspaceId: string | null): string {
  const value = workspaceId?.trim();
  return value ? value : LOCAL_WORKSPACE_KEY;
}

function idOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Read a stored selection without trusting the shapes storage may hold from a
 * previous build: unknown keys are dropped, blank strings become null.
 */
export function sanitizeSelection(raw: unknown): ScopeSelection {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...EMPTY_SELECTION };
  }
  const record = raw as Record<string, unknown>;
  return {
    organizationId: idOrNull(record.organizationId),
    projectId: idOrNull(record.projectId),
    workspaceId: idOrNull(record.workspaceId),
  };
}

/** Whether two selections would persist identically. */
export function sameSelection(left: ScopeSelection, right: ScopeSelection): boolean {
  return (
    left.organizationId === right.organizationId &&
    left.projectId === right.projectId &&
    left.workspaceId === right.workspaceId
  );
}

/**
 * What the selector prints in the trigger. A level that is not known says so
 * in words ("No workspace") instead of being left as an empty slot.
 */
export function scopeSummary(
  selection: ScopeSelection,
  organizations: readonly ScopeOrganization[],
  projects: readonly { id: string; displayName: string }[],
  workspaces: readonly ScopeWorkspace[],
): string {
  const organization =
    organizations.find((entry) => entry.id === selection.organizationId)?.name ?? "Local";
  const project =
    projects.find((entry) => entry.id === selection.projectId)?.displayName ?? "No project";
  const workspace =
    workspaces.find((entry) => entry.id === selection.workspaceId)?.name ?? "No workspace";
  return `${organization} / ${project} / ${workspace}`;
}
