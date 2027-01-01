import { useCallback, useMemo } from "react";
import type { RefObject } from "react";

import type { Project, Thread, ThreadMode } from "../../generated/app-server";
import {
  LEGACY_PROJECT_KEY,
  LEGACY_THREAD_KEY,
  PROJECT_KEY,
  THREAD_KEY,
  readMigratedSelection,
  type LoadSettings,
  type LoadThreads,
  type ReplayThread,
  type SelectionStorage,
  type WorkspaceDispatch,
  type WorkspaceDomainContext,
} from "./types";

/** Locally recorded trust decisions; the server copy is synced best-effort. */
export const TRUSTED_PROJECTS_KEY = "dirgha.desktop.trustedProjects";

export interface ProjectsDependencies {
  runtime: WorkspaceDomainContext["runtime"];
  dispatch: WorkspaceDispatch;
  selectedThreadRef: WorkspaceDomainContext["selectedThreadRef"];
  eventStreamRef: WorkspaceDomainContext["eventStreamRef"];
  reportError: WorkspaceDomainContext["reportError"];
  withBusy: WorkspaceDomainContext["withBusy"];
  selectedProject: Project | null;
  loadedRuntimeRef: RefObject<boolean>;
  loadSettings: LoadSettings;
  loadThreads: LoadThreads;
  replayThread: ReplayThread;
  storage: SelectionStorage;
}

function readTrustedProjectIds(storage: SelectionStorage): string[] {
  try {
    const raw = storage.getItem(TRUSTED_PROJECTS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

/** Remember one folder as trusted before any server call is attempted. */
export function rememberTrustedProject(
  storage: SelectionStorage,
  projectId: string,
): void {
  const ids = readTrustedProjectIds(storage);
  if (ids.includes(projectId)) return;
  storage.setItem(TRUSTED_PROJECTS_KEY, JSON.stringify([...ids, projectId]));
}

/** Overlay local trust onto a server project list. */
export function applyLocalTrust(
  projects: readonly Project[],
  storage: SelectionStorage,
): Project[] {
  const trusted = new Set(readTrustedProjectIds(storage));
  if (trusted.size === 0) return [...projects];
  return projects.map((project) =>
    project.trustState !== "trusted" && trusted.has(project.id)
      ? { ...project, trustState: "trusted" }
      : project,
  );
}

export function selectProjectId(
  projects: readonly Project[],
  preferredProjectId: string | null,
): string | null {
  return (
    projects.find((project) => project.id === preferredProjectId)?.id ??
    projects[0]?.id ??
    null
  );
}

export async function loadProjectsOperation(
  dependencies: Pick<
    ProjectsDependencies,
    | "runtime"
    | "dispatch"
    | "reportError"
    | "loadedRuntimeRef"
    | "loadSettings"
    | "loadThreads"
    | "storage"
  >,
): Promise<void> {
  if (dependencies.loadedRuntimeRef.current) return;
  dependencies.loadedRuntimeRef.current = true;
  try {
    const result = await dependencies.runtime.request("project/list", { limit: 500 });
    const preferredProject = readMigratedSelection(
      dependencies.storage,
      PROJECT_KEY,
      LEGACY_PROJECT_KEY,
    );
    const projects = applyLocalTrust(result.projects, dependencies.storage);
    const selected = selectProjectId(projects, preferredProject);
    dependencies.dispatch({
      type: "projects",
      projects,
      selectedProjectId: selected,
    });
    if (selected) {
      dependencies.storage.setItem(PROJECT_KEY, selected);
      const selectedThread = await dependencies.loadThreads(
        selected,
        readMigratedSelection(dependencies.storage, THREAD_KEY, LEGACY_THREAD_KEY),
        true,
      );
      await dependencies.loadSettings(selectedThread?.projectId ?? selected);
    } else {
      await dependencies.loadSettings();
    }
  } catch (error) {
    dependencies.loadedRuntimeRef.current = false;
    dependencies.reportError(error);
  }
}

export function openProjectOperation(
  dependencies: Pick<
    ProjectsDependencies,
    | "runtime"
    | "dispatch"
    | "selectedThreadRef"
    | "eventStreamRef"
    | "withBusy"
    | "loadSettings"
    | "loadThreads"
    | "storage"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const path = await dependencies.runtime.pickDirectory();
    if (!path) return;
    const result = await dependencies.runtime.request("project/add", {
      path,
      trustState: "untrusted",
    });
    dependencies.dispatch({ type: "project-upsert", project: result.project });
    dependencies.dispatch({
      type: "select-project",
      projectId: result.project.id,
    });
    dependencies.selectedThreadRef.current = null;
    dependencies.eventStreamRef.current?.stop();
    dependencies.storage.setItem(PROJECT_KEY, result.project.id);
    await dependencies.loadThreads(result.project.id);
    await dependencies.loadSettings(result.project.id);
  });
}

export function selectProjectOperation(
  dependencies: Pick<
    ProjectsDependencies,
    | "dispatch"
    | "selectedThreadRef"
    | "eventStreamRef"
    | "withBusy"
    | "loadSettings"
    | "loadThreads"
    | "storage"
  >,
  projectId: string,
): Promise<void> {
  return dependencies.withBusy(async () => {
    dependencies.dispatch({ type: "select-project", projectId });
    dependencies.selectedThreadRef.current = null;
    dependencies.eventStreamRef.current?.stop();
    dependencies.storage.setItem(PROJECT_KEY, projectId);
    await dependencies.loadThreads(
      projectId,
      readMigratedSelection(dependencies.storage, THREAD_KEY, LEGACY_THREAD_KEY),
    );
    await dependencies.loadSettings(projectId);
  });
}

export function trustProjectOperation(
  dependencies: Pick<
    ProjectsDependencies,
    "runtime" | "dispatch" | "selectedProject" | "withBusy" | "storage"
  >,
): Promise<void> {
  return dependencies.withBusy(async () => {
    const project = dependencies.selectedProject;
    if (!project) return;
    // Local first: the trust decision is durable before the server round-trip,
    // so a service that exits mid-call cannot leave the folder untrusted.
    rememberTrustedProject(dependencies.storage, project.id);
    dependencies.dispatch({
      type: "project-upsert",
      project: { ...project, trustState: "trusted" },
    });
    try {
      const result = await dependencies.runtime.request("project/update", {
        projectId: project.id,
        trustState: "trusted",
      });
      dependencies.dispatch({ type: "project-upsert", project: result.project });
    } catch (error) {
      // Keep the local trust; the server copy catches up next time it is up.
      dependencies.dispatch({
        type: "log",
        message: `trustProject: server sync failed (${
          error instanceof Error ? error.message : String(error)
        })`,
      });
    }
  });
}

export function createThreadOperation(
  dependencies: Pick<
    ProjectsDependencies,
    | "runtime"
    | "dispatch"
    | "selectedThreadRef"
    | "selectedProject"
    | "withBusy"
    | "replayThread"
    | "storage"
  >,
  mode: ThreadMode = "code",
  title?: string,
): Promise<Thread | undefined> {
  return dependencies.withBusy(async () => {
    if (!dependencies.selectedProject) return;
    const result = await dependencies.runtime.request("thread/start", {
      projectId: dependencies.selectedProject.id,
      title: title ?? (mode === "paper" ? "New Paper2Code run" : "New task"),
      mode,
    });
    dependencies.dispatch({ type: "thread-upsert", thread: result.thread });
    dependencies.dispatch({
      type: "select-thread",
      threadId: result.thread.id,
    });
    dependencies.selectedThreadRef.current = result.thread.id;
    dependencies.storage.setItem(THREAD_KEY, result.thread.id);
    await dependencies.replayThread(result.thread.id);
    return result.thread;
  });
}

export function useProjectsDomain(dependencies: ProjectsDependencies) {
  const {
    runtime,
    dispatch,
    selectedThreadRef,
    eventStreamRef,
    reportError,
    withBusy,
    selectedProject,
    loadedRuntimeRef,
    loadSettings,
    loadThreads,
    replayThread,
    storage,
  } = dependencies;

  const loadProjects = useCallback(
    () =>
      loadProjectsOperation({
        runtime,
        dispatch,
        reportError,
        loadedRuntimeRef,
        loadSettings,
        loadThreads,
        storage,
      }),
    [
      dispatch,
      loadedRuntimeRef,
      loadSettings,
      loadThreads,
      reportError,
      runtime,
      storage,
    ],
  );

  const openProject = useCallback(
    () =>
      openProjectOperation({
        runtime,
        dispatch,
        selectedThreadRef,
        eventStreamRef,
        withBusy,
        loadSettings,
        loadThreads,
        storage,
      }),
    [
      dispatch,
      eventStreamRef,
      loadSettings,
      loadThreads,
      runtime,
      selectedThreadRef,
      storage,
      withBusy,
    ],
  );

  const selectProject = useCallback(
    (projectId: string) =>
      selectProjectOperation(
        {
          dispatch,
          selectedThreadRef,
          eventStreamRef,
          withBusy,
          loadSettings,
          loadThreads,
          storage,
        },
        projectId,
      ),
    [
      dispatch,
      eventStreamRef,
      loadSettings,
      loadThreads,
      selectedThreadRef,
      storage,
      withBusy,
    ],
  );

  const trustProject = useCallback(
    () =>
      trustProjectOperation({
        runtime,
        dispatch,
        selectedProject,
        withBusy,
        storage,
      }),
    [dispatch, runtime, selectedProject, withBusy, storage],
  );

  const createThread = useCallback(
    (mode: ThreadMode = "code", title?: string) =>
      createThreadOperation(
        {
          runtime,
          dispatch,
          selectedThreadRef,
          selectedProject,
          withBusy,
          replayThread,
          storage,
        },
        mode,
        title,
      ),
    [
      dispatch,
      replayThread,
      runtime,
      selectedProject,
      selectedThreadRef,
      storage,
      withBusy,
    ],
  );

  return useMemo(
    () => ({
      loadProjects,
      openProject,
      selectProject,
      trustProject,
      createThread,
    }),
    [loadProjects, openProject, selectProject, trustProject, createThread],
  );
}
