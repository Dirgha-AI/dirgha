import { describe, expect, it, vi } from "vitest";

import type {
  Project,
  SettingsSnapshot,
  Thread,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import {
  applyLocalTrust,
  selectProjectId,
  trustProjectOperation,
} from "./projects";
import {
  applySettingsOperation,
  updateSettingsOperation,
  type ApplySettings,
} from "./settings";
import { selectThreadForProject } from "./threads";
import { runWithBusy, type WithBusy } from "./types";

const project: Project = {
  id: "project-1",
  canonicalPath: "/workspace/project-1",
  displayName: "Project one",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-07-16T00:00:00Z",
  updatedAt: "2026-07-16T00:00:00Z",
  lastOpenedAt: "2026-07-16T00:00:00Z",
};

const secondProject: Project = {
  ...project,
  id: "project-2",
  canonicalPath: "/workspace/project-2",
  displayName: "Project two",
};

const thread: Thread = {
  id: "thread-1",
  projectId: project.id,
  parentThreadId: null,
  title: "Session one",
  mode: "code",
  status: "idle",
  model: null,
  connectionId: null,
  reasoningEffort: null,
  contextWindow: null,
  accessPresetOverride: null,
  workspacePath: project.canonicalPath,
  worktreePath: null,
  createdAt: "2026-07-16T00:00:00Z",
  updatedAt: "2026-07-16T00:00:00Z",
  archivedAt: null,
};

const secondThread: Thread = {
  ...thread,
  id: "thread-2",
  projectId: secondProject.id,
  title: "Session two",
  workspacePath: secondProject.canonicalPath,
  updatedAt: "2026-07-16T01:00:00Z",
};

describe("workspace selection helpers", () => {
  it("keeps a valid preferred project and otherwise falls back deterministically", () => {
    expect(selectProjectId([project, secondProject], secondProject.id)).toBe(
      secondProject.id,
    );
    expect(selectProjectId([project, secondProject], "missing")).toBe(project.id);
    expect(selectProjectId([], "missing")).toBeNull();
  });

  it("selects the preferred Thread only in the requested project unless allowed", () => {
    expect(
      selectThreadForProject([thread, secondThread], project.id, secondThread.id),
    ).toBe(thread);
    expect(
      selectThreadForProject(
        [thread, secondThread],
        project.id,
        secondThread.id,
        true,
      ),
    ).toBe(secondThread);
    expect(selectThreadForProject([secondThread], project.id)).toBeNull();
  });
});

describe("workspace settings operations", () => {
  const settings = { configRevision: "rev-1" } as SettingsSnapshot;

  function harness(result: SettingsSnapshot | Error) {
    const dispatch = vi.fn();
    const reportError = vi.fn();
    const request = vi.fn();
    if (result instanceof Error) request.mockRejectedValue(result);
    else request.mockResolvedValue({ settings: result });
    const runtime = { request } as unknown as ClientRuntime;
    const withBusy: WithBusy = (operation) =>
      runWithBusy({ dispatch, reportError }, operation);
    const applySettings: ApplySettings = (patch, scope, riskAcknowledged) =>
      applySettingsOperation(
        { runtime, dispatch, selectedProject: project, settings },
        patch,
        scope,
        riskAcknowledged,
      );
    return {
      dispatch,
      reportError,
      request,
      updateSettings: (patch: Parameters<ApplySettings>[0]) =>
        updateSettingsOperation({ applySettings, withBusy }, patch),
    };
  }

  it("returns true and dispatches the server snapshot after a successful update", async () => {
    const nextSettings = { ...settings, configRevision: "rev-2" };
    const test = harness(nextSettings);
    const patch = { security: { accessPreset: "read_only" as const } };

    await expect(test.updateSettings(patch)).resolves.toBe(true);

    expect(test.request).toHaveBeenCalledWith("settings/update", {
      patch,
      scope: "user",
      projectId: project.id,
      expectedRevision: "rev-1",
    });
    expect(test.dispatch).toHaveBeenCalledWith({
      type: "settings",
      settings: nextSettings,
    });
    expect(test.reportError).not.toHaveBeenCalled();
  });

  it("returns false and reports the error without replacing Settings on failure", async () => {
    const error = new Error("config is locked");
    const test = harness(error);

    await expect(test.updateSettings({ agents: {} })).resolves.toBe(false);

    expect(test.reportError).toHaveBeenCalledWith(error);
    expect(test.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "settings" }),
    );
    expect(test.dispatch).toHaveBeenLastCalledWith({ type: "busy", busy: false });
  });
});

describe("local trust before server sync", () => {
  function memoryStorage() {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
  }

  it("keeps the folder trusted when the server update fails", async () => {
    const storage = memoryStorage();
    const untrusted: Project = { ...project, trustState: "untrusted" };
    const dispatch = vi.fn();
    const runtime = {
      request: vi.fn(async () => {
        throw new Error("App Server exited unexpectedly");
      }),
    } as unknown as ClientRuntime;

    await trustProjectOperation({
      runtime,
      dispatch,
      selectedProject: untrusted,
      storage,
      withBusy: (operation) => operation(),
    });

    expect(runtime.request).toHaveBeenCalledWith("project/update", {
      projectId: project.id,
      trustState: "trusted",
    });
    const upserts = dispatch.mock.calls
      .map(([action]) => action)
      .filter((action) => action.type === "project-upsert");
    expect(upserts.at(-1)?.project.trustState).toBe("trusted");
    expect(applyLocalTrust([untrusted], storage)[0]?.trustState).toBe("trusted");
  });

  it("overlays the recorded trust on a later server list", () => {
    const storage = memoryStorage();
    storage.setItem(
      "dirgha.desktop.trustedProjects",
      JSON.stringify([project.id]),
    );
    const listed = applyLocalTrust(
      [
        { ...project, trustState: "untrusted" },
        { ...secondProject, trustState: "untrusted" },
      ],
      storage,
    );
    expect(listed[0]?.trustState).toBe("trusted");
    expect(listed[1]?.trustState).toBe("untrusted");
  });
});
