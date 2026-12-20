/**
 * The selection rules, separate from the popover that paints them.
 *
 * Three effects keep the selector honest: a remembered workspace that is no
 * longer visible falls back to the first one the account can see, the project
 * remembered for a workspace is restored once per workspace, and a project
 * changed from the sidebar is followed rather than duplicated. Writes happen
 * on choices only, so a stale read can never overwrite a newer choice.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Project } from "../../generated/app-server";
import {
  LOCAL_ORGANIZATION,
  scopeWorkspaceKey,
  type ScopeOptionLike,
  type ScopeOrganization,
  type ScopeSelection,
  type ScopeWorkspace,
} from "./scopeContract";
import {
  savedScopeFor,
  saveScopeFor,
  type ScopeSettingsStorage,
} from "./scopeSettings";
import type { ScopeCatalogState } from "./useScopeCatalog";
import type { ScopeWorkspaceStore } from "./scopeWorkspaceStore";

export interface ScopeSelectionController {
  selection: ScopeSelection;
  organizations: ScopeOrganization[];
  workspaces: ScopeWorkspace[];
  effectiveOrganizationId: string;
  optionsFor(level: "organization" | "project" | "workspace"): ScopeOptionLike[];
  selectedIdFor(level: "organization" | "project" | "workspace"): string | null;
  chooseOrganization(organizationId: string): void;
  chooseProject(projectId: string): void;
  chooseWorkspace(workspaceId: string): void;
}

export interface UseScopeSelectionInput {
  projects: Project[];
  selectedProjectId: string | null;
  onSelectProject(projectId: string): void;
  catalog: ScopeCatalogState;
  storage?: ScopeSettingsStorage | null;
  workspaceStore: ScopeWorkspaceStore;
}

export function useScopeSelection({
  projects,
  selectedProjectId,
  onSelectProject,
  catalog,
  storage,
  workspaceStore,
}: UseScopeSelectionInput): ScopeSelectionController {
  const organizations = useMemo<ScopeOrganization[]>(
    () => [catalog.organization ?? LOCAL_ORGANIZATION],
    [catalog.organization],
  );
  const workspaces = catalog.workspaces;
  const [selection, setSelection] = useState<ScopeSelection>(() => ({
    organizationId: null,
    projectId: selectedProjectId,
    workspaceId: workspaceStore.read(),
  }));
  const restoredFor = useRef<string | null>(null);
  const lastSelectedProject = useRef(selectedProjectId);
  const workspaceKey = scopeWorkspaceKey(selection.workspaceId);
  const effectiveOrganizationId =
    selection.organizationId ??
    catalog.organization?.id ??
    LOCAL_ORGANIZATION.id;

  // A remembered workspace id that the account can no longer see falls back to
  // the first visible one; that fallback is written back so next start agrees.
  useEffect(() => {
    if (catalog.phase !== "ready") return;
    const visible = workspaces.some((entry) => entry.id === selection.workspaceId);
    if (visible) return;
    const fallback = workspaces[0]?.id ?? null;
    if (fallback === selection.workspaceId) return;
    setSelection((current) => ({ ...current, workspaceId: fallback }));
    workspaceStore.write(fallback);
  }, [catalog.phase, selection.workspaceId, workspaceStore, workspaces]);

  // Once an account organization is known, it is the selection's
  // organization; the display fallback covers the moments before this runs.
  useEffect(() => {
    const organization = catalog.organization;
    if (!organization) return;
    setSelection((current) =>
      current.organizationId
        ? current
        : { ...current, organizationId: organization.id },
    );
  }, [catalog.organization]);

  // Restore the project remembered for this workspace, once per workspace.
  // Wait for the catalog to settle so an account organization can be checked
  // against the list rather than against the local placeholder.
  useEffect(() => {
    if (catalog.phase === "connecting") return;
    if (restoredFor.current === workspaceKey) return;
    restoredFor.current = workspaceKey;
    const saved = savedScopeFor(workspaceKey, storage);
    if (!saved) return;
    const organizationId =
      saved.organizationId &&
      organizations.some((entry) => entry.id === saved.organizationId)
        ? saved.organizationId
        : selection.organizationId;
    const projectId =
      saved.projectId && projects.some((entry) => entry.id === saved.projectId)
        ? saved.projectId
        : selection.projectId;
    if (organizationId !== selection.organizationId || projectId !== selection.projectId) {
      setSelection((current) => ({ ...current, organizationId, projectId }));
    }
    if (projectId && projectId !== selectedProjectId) onSelectProject(projectId);
  }, [
    catalog.phase,
    workspaceKey,
    storage,
    organizations,
    projects,
    selection.organizationId,
    selection.projectId,
    selectedProjectId,
    onSelectProject,
  ]);

  // The shell can change projects from the sidebar; follow it. Only a changed
  // prop counts: on mount the prop is the pre-restore answer and must not
  // overwrite the project the restore just read from settings.
  useEffect(() => {
    if (lastSelectedProject.current === selectedProjectId) return;
    lastSelectedProject.current = selectedProjectId;
    setSelection((current) =>
      current.projectId === selectedProjectId
        ? current
        : { ...current, projectId: selectedProjectId },
    );
  }, [selectedProjectId]);

  const commit = useCallback(
    (next: ScopeSelection) => {
      setSelection(next);
      saveScopeFor(next.workspaceId, next, storage);
    },
    [storage],
  );

  const chooseOrganization = useCallback(
    (organizationId: string) => commit({ ...selection, organizationId }),
    [commit, selection],
  );

  const chooseProject = useCallback(
    (projectId: string) => {
      commit({ ...selection, projectId });
      if (projectId !== selectedProjectId) onSelectProject(projectId);
    },
    [commit, selection, selectedProjectId, onSelectProject],
  );

  const chooseWorkspace = useCallback(
    (workspaceId: string) => {
      const key = scopeWorkspaceKey(workspaceId);
      const saved = savedScopeFor(key, storage);
      const organizationId =
        saved?.organizationId &&
        organizations.some((entry) => entry.id === saved.organizationId)
          ? saved.organizationId
          : effectiveOrganizationId;
      const projectId =
        saved?.projectId && projects.some((entry) => entry.id === saved.projectId)
          ? saved.projectId
          : selection.projectId;
      const next: ScopeSelection = { organizationId, projectId, workspaceId };
      setSelection(next);
      restoredFor.current = key;
      workspaceStore.write(workspaceId);
      saveScopeFor(key, next, storage);
      if (projectId && projectId !== selectedProjectId) onSelectProject(projectId);
    },
    [
      storage,
      organizations,
      projects,
      effectiveOrganizationId,
      selection.projectId,
      workspaceStore,
      selectedProjectId,
      onSelectProject,
    ],
  );

  const optionsFor = useCallback(
    (level: "organization" | "project" | "workspace"): ScopeOptionLike[] => {
      if (level === "organization") {
        return organizations.map((organization) => ({
          id: organization.id,
          label: organization.name,
          detail: organization.detail,
        }));
      }
      if (level === "project") {
        return projects.map((project) => ({
          id: project.id,
          label: project.displayName,
          detail: project.canonicalPath,
        }));
      }
      return workspaces.map((workspace) => ({
        id: workspace.id,
        label: workspace.name,
        detail: workspace.slug,
      }));
    },
    [organizations, projects, workspaces],
  );

  const selectedIdFor = useCallback(
    (level: "organization" | "project" | "workspace"): string | null => {
      if (level === "organization") return effectiveOrganizationId;
      if (level === "project") return selection.projectId;
      return selection.workspaceId;
    },
    [effectiveOrganizationId, selection.projectId, selection.workspaceId],
  );

  return {
    selection,
    organizations,
    workspaces,
    effectiveOrganizationId,
    optionsFor,
    selectedIdFor,
    chooseOrganization,
    chooseProject,
    chooseWorkspace,
  };
}
