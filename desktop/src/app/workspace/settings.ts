import { useCallback, useMemo } from "react";

import type {
  ConfigScope,
  ExecutionAccessPreset,
  JsonObject,
  Project,
  SettingsSnapshot,
  Thread,
} from "../../generated/app-server";
import { confirmAction } from "../../platform/confirmAction";
import type {
  LoadSettings,
  WithBusy,
  WorkspaceDispatch,
  WorkspaceDomainContext,
  WorkspaceTranslator,
} from "./types";

export interface SettingsDependencies {
  runtime: WorkspaceDomainContext["runtime"];
  dispatch: WorkspaceDispatch;
  selectedProject: Project | null;
  selectedThread: Thread | null;
  settings: SettingsSnapshot | null;
  t: WorkspaceTranslator;
  withBusy: WithBusy;
}

export type ApplySettings = (
  patch: JsonObject,
  scope?: ConfigScope,
  riskAcknowledged?: boolean,
) => Promise<void>;

export async function loadSettingsOperation(
  dependencies: Pick<SettingsDependencies, "runtime" | "dispatch">,
  projectId?: string | null,
): Promise<void> {
  const result = await dependencies.runtime.request("settings/read", {
    ...(projectId ? { projectId } : {}),
  });
  dependencies.dispatch({ type: "settings", settings: result.settings });
}

export async function applySettingsOperation(
  dependencies: Pick<
    SettingsDependencies,
    "runtime" | "dispatch" | "selectedProject" | "settings"
  >,
  patch: JsonObject,
  scope: ConfigScope = "user",
  riskAcknowledged = false,
): Promise<void> {
  // User-scoped writes carry the revision this UI last read, so a
  // config changed elsewhere (another window, an external editor)
  // surfaces as a conflict instead of being silently clobbered.
  const expectedRevision =
    scope === "user" ? dependencies.settings?.configRevision : undefined;
  const result = await dependencies.runtime.request("settings/update", {
    patch,
    scope,
    ...(dependencies.selectedProject
      ? { projectId: dependencies.selectedProject.id }
      : {}),
    ...(riskAcknowledged ? { riskAcknowledged: true } : {}),
    ...(expectedRevision ? { expectedRevision } : {}),
  });
  dependencies.dispatch({ type: "settings", settings: result.settings });
}

export async function setAccessPresetOperation(
  dependencies: Pick<
    SettingsDependencies,
    "runtime" | "dispatch" | "selectedThread" | "t" | "withBusy"
  >,
  preset: ExecutionAccessPreset | null,
): Promise<boolean> {
  const { selectedThread } = dependencies;
  if (!selectedThread) return false;
  if (selectedThread.accessPresetOverride === preset) return true;
  if (
    preset === "full_access" &&
    !(await confirmAction(
      dependencies.t(
        "confirm.fullAccess.message",
        "Full access lets tools run without approval and outside the workspace " +
          "sandbox for this Session. Dirgha may read, modify, or execute " +
          "files anywhere your account can access.",
      ),
      {
        title: dependencies.t("confirm.fullAccess.title", "Enable Full access?"),
        kind: "warning",
        confirmLabel: dependencies.t(
          "confirm.fullAccess.confirm",
          "Enable Full access",
        ),
        cancelLabel: dependencies.t(
          "confirm.fullAccess.cancel",
          "Keep current access",
        ),
      },
    ))
  ) {
    return false;
  }
  const applied = await dependencies.withBusy(async () => {
    const result = await dependencies.runtime.request("thread/permission/update", {
      threadId: selectedThread.id,
      accessPreset: preset,
      ...(preset === "full_access" ? { riskAcknowledged: true } : {}),
    });
    dependencies.dispatch({ type: "thread-upsert", thread: result.thread });
    return true;
  });
  return applied === true;
}

export function refreshSettingsOperation(
  dependencies: Pick<SettingsDependencies, "withBusy"> & {
    loadSettings: LoadSettings;
    selectedProjectId: string | null;
  },
): Promise<void> {
  return dependencies.withBusy(() =>
    dependencies.loadSettings(dependencies.selectedProjectId ?? undefined),
  );
}

export async function updateSettingsOperation(
  dependencies: { applySettings: ApplySettings; withBusy: WithBusy },
  patch: JsonObject,
  scope: ConfigScope = "user",
  riskAcknowledged = false,
): Promise<boolean> {
  const applied = await dependencies.withBusy(async () => {
    await dependencies.applySettings(patch, scope, riskAcknowledged);
    return true;
  });
  return applied === true;
}

export function useSettingsDomain(dependencies: SettingsDependencies) {
  const {
    runtime,
    dispatch,
    selectedProject,
    selectedThread,
    settings,
    t,
    withBusy,
  } = dependencies;

  const loadSettings = useCallback(
    (projectId?: string | null) =>
      loadSettingsOperation({ runtime, dispatch }, projectId),
    [dispatch, runtime],
  );

  const applySettings = useCallback(
    (patch: JsonObject, scope: ConfigScope = "user", riskAcknowledged = false) =>
      applySettingsOperation(
        { runtime, dispatch, selectedProject, settings },
        patch,
        scope,
        riskAcknowledged,
      ),
    [dispatch, runtime, selectedProject, settings],
  );

  const setAccessPreset = useCallback(
    (preset: ExecutionAccessPreset | null) =>
      setAccessPresetOperation(
        { runtime, dispatch, selectedThread, t, withBusy },
        preset,
      ),
    [dispatch, runtime, selectedThread, t, withBusy],
  );

  const refreshSettings = useCallback(
    () =>
      refreshSettingsOperation({
        loadSettings,
        selectedProjectId: selectedProject?.id ?? null,
        withBusy,
      }),
    [loadSettings, selectedProject?.id, withBusy],
  );

  const updateSettings = useCallback(
    (patch: JsonObject, scope: ConfigScope = "user", riskAcknowledged = false) =>
      updateSettingsOperation({ applySettings, withBusy }, patch, scope, riskAcknowledged),
    [applySettings, withBusy],
  );

  return useMemo(
    () => ({
      loadSettings,
      setAccessPreset,
      refreshSettings,
      updateSettings,
    }),
    [loadSettings, setAccessPreset, refreshSettings, updateSettings],
  );
}
