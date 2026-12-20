/**
 * Shell target hydration (DESK-27 follow-up): a new window opens the Session
 * or file persisted for its label on launch, falls back to home when that
 * target is missing/unopenable, and writes target switches back.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { SettingsSnapshot, Thread } from "../../generated/app-server";
import { initialWorkspaceState, type WorkspaceState } from "../../app/workspaceState";
import type { DesktopUiController } from "../../app/useDesktopUi";
import type { WorkspaceController } from "../../app/workspace/types";
import { LAYOUT_VERSION, WINDOW_LAYOUT_KEY } from "../../app/window/layoutSnapshot";
import type {
  WindowCapabilities,
  WindowOpenOutcome,
  WindowOpenSpec,
  WindowPlatform,
} from "../../app/window/platform";
import {
  HOME_TARGET,
  type WindowTarget,
} from "../../app/window/targets";
import { readWindowTarget } from "../../app/window/targetHydration";
import type { StateStore } from "../../app/window/types";
import { useWindowTargetHydration } from "./useWindowTargetHydration";

const NOW = "2026-12-20T10:00:00.000Z";

function thread(id: string): Thread {
  return {
    id,
    projectId: "project-1",
    parentThreadId: null,
    title: `Session ${id}`,
    mode: "code",
    status: "idle",
    model: null,
    connectionId: null,
    reasoningEffort: null,
    contextWindow: null,
    accessPresetOverride: null,
    workspacePath: "/workspace",
    worktreePath: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
}

function readyState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    ...initialWorkspaceState,
    runtime: {
      phase: "ready",
      message: null,
      launchSource: null,
      serverInfo: null,
    },
    settings: {} as SettingsSnapshot,
    threads: [thread("thread-1"), thread("thread-2")],
    ...overrides,
  };
}

function snapshot(target: WindowTarget, label = "win-2"): string {
  return JSON.stringify({
    version: LAYOUT_VERSION,
    windows: [
      {
        label,
        target,
        state: {
          bounds: { x: 100, y: 100, width: 1000, height: 700 },
          maximized: false,
          displayId: "primary",
        },
      },
    ],
    activeLabel: label,
    behavior: "keep",
    savedAt: NOW,
  });
}

function memoryStore(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries));
  const store: StateStore & { values: Map<string, string> } = {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
  return store;
}

class LabelPlatform implements WindowPlatform {
  capabilities(): WindowCapabilities {
    return { multiWindow: true, reason: null };
  }
  async currentWindowLabel() {
    return "win-2";
  }
  async listDisplays() {
    return [];
  }
  async openWindow(spec: WindowOpenSpec): Promise<WindowOpenOutcome> {
    return { label: spec.label, created: true, reason: null };
  }
  async focusWindow() {
    return true;
  }
  async closeWindow() {
    return true;
  }
  async confirmDiscard() {
    return true;
  }
  async quit() {}
}

type UiStub = Pick<
  DesktopUiController,
  "destination" | "navigateTo" | "openInspector"
>;

function makeUi(): UiStub {
  return {
    destination: "threads",
    navigateTo: vi.fn(async () => true),
    openInspector: vi.fn(),
  } as unknown as UiStub;
}

interface HarnessProps {
  initial: WorkspaceState;
  store: StateStore;
  ui: UiStub;
  verifyFile?: (path: string, threadId: string) => Promise<boolean>;
  onView?: (view: ReturnType<typeof useWindowTargetHydration>) => void;
  onController?: (controller: Pick<WorkspaceController, "state" | "selectedThread" | "selectThread">) => void;
}

function Harness({ initial, store, ui, verifyFile, onView, onController }: HarnessProps) {
  const [state, setState] = useState(initial);
  const selectedThread =
    state.threads.find((candidate) => candidate.id === state.selectedThreadId) ?? null;
  const controllerRef = useRef({
    state,
    selectedThread,
    selectThread: async (threadId: string) => {
      setState((current) => ({ ...current, selectedThreadId: threadId }));
    },
  });
  controllerRef.current = {
    state,
    selectedThread,
    selectThread: controllerRef.current.selectThread,
  };
  onController?.(controllerRef.current);
  const view = useWindowTargetHydration({
    controller: controllerRef.current,
    ui,
    platform: new LabelPlatform(),
    store,
    now: () => NOW,
    verifyFile,
  });
  onView?.(view);
  return (
    <div>
      <span data-testid="selected">{state.selectedThreadId ?? "none"}</span>
      <span data-testid="hydrated">{view.hydrated ? "yes" : "no"}</span>
      <span data-testid="launch-file">{view.launchFile ?? "none"}</span>
      <button
        type="button"
        onClick={() => void controllerRef.current.selectThread("thread-2")}
      >
        switch session
      </button>
      <button
        type="button"
        onClick={() => view.recognizeActiveFile("src/b.ts")}
      >
        switch file
      </button>
    </div>
  );
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("window target hydration on launch", () => {
  it("opens the persisted Session as the active Session", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: snapshot({ kind: "session", id: "thread-2" }),
    });
    render(
      <Harness
        initial={readyState()}
        store={store}
        ui={makeUi()}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("selected").textContent).toBe("thread-2"),
    );
    expect(screen.getByTestId("hydrated").textContent).toBe("yes");
    expect(readWindowTarget(store, "win-2").target).toEqual({
      kind: "session",
      id: "thread-2",
    });
  });

  it("opens the persisted file in the inspector workbench", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: snapshot({ kind: "file", path: "src/a.ts" }),
    });
    const ui = makeUi();
    const verifyFile = vi.fn(async () => true);
    render(
      <Harness
        initial={readyState({ selectedThreadId: "thread-1" })}
        store={store}
        ui={ui}
        verifyFile={verifyFile}
      />,
    );
    await waitFor(() => expect(verifyFile).toHaveBeenCalledWith("src/a.ts", "thread-1"));
    expect(ui.openInspector).toHaveBeenCalledWith("files");
    await waitFor(() =>
      expect(screen.getByTestId("launch-file").textContent).toBe("src/a.ts"),
    );
    expect(screen.getByTestId("hydrated").textContent).toBe("yes");
  });

  it("falls back to home when the persisted Session is gone", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: snapshot({ kind: "session", id: "deleted-thread" }),
    });
    render(
      <Harness
        initial={readyState({ threads: [thread("thread-1")] })}
        store={store}
        ui={makeUi()}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("hydrated").textContent).toBe("yes"),
    );
    expect(screen.getByTestId("selected").textContent).toBe("none");
    expect(readWindowTarget(store, "win-2").target).toEqual(HOME_TARGET);
  });

  it("falls back to home when the persisted file cannot be reopened", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: snapshot({ kind: "file", path: "src/missing.ts" }),
    });
    const ui = makeUi();
    const verifyFile = vi.fn(async () => false);
    render(
      <Harness
        initial={readyState({ selectedThreadId: "thread-1" })}
        store={store}
        ui={ui}
        verifyFile={verifyFile}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("hydrated").textContent).toBe("yes"),
    );
    expect(screen.getByTestId("launch-file").textContent).toBe("none");
    expect(ui.openInspector).not.toHaveBeenCalled();
    expect(readWindowTarget(store, "win-2").target).toEqual(HOME_TARGET);
  });
});

describe("persisting target switches inside the window", () => {
  it("writes the new Session or file back for restore", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: snapshot({ kind: "session", id: "thread-1" }),
    });
    render(
      <Harness
        initial={readyState()}
        store={store}
        ui={makeUi()}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("selected").textContent).toBe("thread-1"),
    );

    fireEvent.click(screen.getByRole("button", { name: "switch session" }));
    await waitFor(() =>
      expect(readWindowTarget(store, "win-2").target).toEqual({
        kind: "session",
        id: "thread-2",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "switch file" }));
    await waitFor(() =>
      expect(readWindowTarget(store, "win-2").target).toEqual({
        kind: "file",
        path: "src/b.ts",
      }),
    );
  });
});
