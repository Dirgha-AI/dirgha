/**
 * Open-in-new-window entry points (DESK-27 follow-up): sidebar row action and
 * command palette command over the real WindowLifecycle with a fake platform.
 * Covers exact-target open, focus dedupe, the 12-window ceiling, web
 * single-window degradation and reachability at 320 / 768 / 1440.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../app/escapeLayer";
import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { MAX_WINDOWS, WindowLifecycle } from "../../app/window/lifecycle";
import type { WindowCapabilities, WindowOpenOutcome, WindowOpenSpec, WindowPlatform } from "../../app/window/platform";
import type { DisplayInfo, StateStore } from "../../app/window/types";
import { __resetDialogsForTests } from "../../components/dialogStack";
import type { Project, Thread } from "../../generated/app-server";
import type { SidecarStatus } from "../../rpc/contracts";
import { CommandPalette } from "../navigation/CommandPalette";
import type { CommandContext } from "../navigation/commands";
import { DesktopSidebar } from "../navigation/DesktopSidebar";
import { useOpenInNewWindow } from "./useOpenInNewWindow";

const NOW = "2026-12-20T10:00:00.000Z";
const primary: DisplayInfo = { id: "primary", workArea: { x: 0, y: 0, width: 1920, height: 1080 } };

class FakePlatform implements WindowPlatform {
  multiWindow = true;
  reason = "The host has one window.";
  readonly openCalls: WindowOpenSpec[] = [];
  readonly focusCalls: string[] = [];

  capabilities(): WindowCapabilities {
    return {
      multiWindow: this.multiWindow,
      reason: this.multiWindow ? null : this.reason,
    };
  }
  async listDisplays(): Promise<readonly DisplayInfo[]> {
    return [primary];
  }
  async openWindow(spec: WindowOpenSpec): Promise<WindowOpenOutcome> {
    this.openCalls.push(spec);
    return this.multiWindow
      ? { label: spec.label, created: true, reason: null }
      : { label: spec.label, created: false, reason: this.reason };
  }
  async focusWindow(label: string): Promise<boolean> {
    this.focusCalls.push(label);
    return this.multiWindow;
  }
  async closeWindow(): Promise<boolean> { return this.multiWindow; }
  async confirmDiscard(): Promise<boolean> { return false; }
  async quit(): Promise<void> { return undefined; }
}

function memoryStore(): StateStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

const project: Project = {
  id: "proj-1", canonicalPath: "/workspace/demo", displayName: "Demo",
  trustState: "trusted", settings: {},
  createdAt: "2026-12-19T00:00:00Z", updatedAt: "2026-12-19T00:00:00Z",
  lastOpenedAt: "2026-12-19T00:00:00Z",
};

const thread: Thread = {
  id: "thread-1", projectId: "proj-1", parentThreadId: null,
  title: "Recovered task", mode: "code", status: "idle", model: null,
  connectionId: null, reasoningEffort: null, contextWindow: null,
  accessPresetOverride: null, workspacePath: "/workspace/demo",
  worktreePath: null, createdAt: "2026-12-19T00:00:00Z",
  updatedAt: "2026-12-19T00:00:00Z", archivedAt: null,
};

const readyRuntime: SidecarStatus = {
  phase: "ready", message: null, launchSource: "test", serverInfo: null,
};

const noop = () => undefined;
const asyncNoop = async () => undefined;

async function makeManager(platform = new FakePlatform()) {
  const manager = new WindowLifecycle(platform, memoryStore(), {
    now: () => NOW,
  });
  await manager.ensureRestored();
  return { manager, platform };
}

function SidebarHarness({ manager }: { manager: WindowLifecycle }) {
  const windows = useOpenInNewWindow(manager);
  return (
    <>
      <DesktopSidebar
        projects={[project]} threads={[thread]} selectedProjectId={project.id}
        selectedThreadId={null} query="" busy={false} runtime={readyRuntime}
        destination="threads" settingsOpen={false} onDestination={noop}
        onOpenSettings={noop} onQueryChange={noop} onOpenProject={noop}
        onSelectProject={noop} onCreateThread={noop} onSelectThread={noop}
        onRenameThread={asyncNoop} onArchiveThread={asyncNoop}
        onDeleteThread={asyncNoop}
        onOpenInNewWindow={(threadId) => void windows.openSession(threadId)}
        openInNewWindowReason={windows.disabledReason}
      />
      {windows.notice ? <p role="status" data-window-notice>{windows.notice}</p> : null}
    </>
  );
}

const NOOPS = {
  navigate: noop,
  openSettings: noop,
  closeSettings: noop,
  createThread: noop,
  forkThread: noop,
  openHandoff: noop,
  renameThread: noop,
  archiveThread: noop,
  deleteThread: noop,
  openProject: noop,
  trustProject: noop,
  restartRuntime: noop,
  toggleInspector: noop,
  openInspector: noop,
  toggleSidebar: noop,
  toggleThreadExpanded: noop,
  setTranscriptMode: noop,
  setTheme: noop,
  resetAppearance: noop,
  setFontSize: noop,
  copyText: noop,
  openConfigFile: noop,
};

function paletteContext(
  windows: ReturnType<typeof useOpenInNewWindow>,
): CommandContext {
  return {
    destination: "threads",
    narrow: false,
    busy: false,
    settingsOpen: false,
    configPath: null,
    project,
    thread,
    transcriptMode: "normal",
    theme: "system",
    hasImportedTheme: false,
    fontSize: 14,
    clipboardAvailable: true,
    ...NOOPS,
    canOpenInNewWindow: windows.multiWindow,
    openInNewWindowReason: windows.disabledReason,
    openCurrentSessionInNewWindow: () => {
      if (thread) void windows.openSession(thread.id);
    },
  };
}

function PaletteHarness({ manager, onClose }: { manager: WindowLifecycle; onClose: () => void }) {
  const windows = useOpenInNewWindow(manager);
  return (
    <>
      <CommandPalette open onClose={onClose} context={paletteContext(windows)} />
      {windows.notice ? <p role="status" data-window-notice>{windows.notice}</p> : null}
    </>
  );
}

function setWidth(width: number): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const limit = /\(max-width:\s*(\d+)px\)/.exec(query);
      return {
        matches: limit ? width <= Number(limit[1]) : false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
    },
  });
}

function openRowMenu(): void {
  fireEvent.click(
    screen.getByRole("button", { name: "Session actions for Recovered task" }),
  );
}

beforeAll(() => {
  initI18n();
  __setLocaleForTests("en");
  if (!("ResizeObserver" in globalThis)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver =
      ResizeObserverStub;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

beforeEach(() => {
  localStorage.clear();
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
});

describe("sidebar open in new window", () => {
  it("opens that exact Session target from the row menu", async () => {
    const { manager, platform } = await makeManager();
    render(<SidebarHarness manager={manager} />);

    openRowMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Open in new window" }),
    );

    await waitFor(() => expect(platform.openCalls).toHaveLength(2));
    expect(platform.openCalls[1].target).toEqual({
      kind: "session",
      id: "thread-1",
    });
    expect(
      manager.getView().windows.some(
        (window) =>
          window.target.kind === "session" && window.target.id === "thread-1",
      ),
    ).toBe(true);
    expect(await screen.findByText(/Opened in a new window/)).toBeTruthy();
  });

  it("focuses the existing window when the same Session is opened twice", async () => {
    const { manager, platform } = await makeManager();
    render(<SidebarHarness manager={manager} />);

    openRowMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Open in new window" }),
    );
    await waitFor(() => expect(platform.openCalls).toHaveLength(2));

    openRowMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Open in new window" }),
    );
    await waitFor(() => expect(platform.focusCalls).toContain("win-2"));
    expect(platform.openCalls).toHaveLength(2);
    expect(manager.getView().windows).toHaveLength(2);
  });
});

describe("command palette open in new window", () => {
  it("opens the active Session target and closes the palette", async () => {
    const { manager, platform } = await makeManager();
    const onClose = vi.fn();
    render(<PaletteHarness manager={manager} onClose={onClose} />);

    fireEvent.click(
      screen.getByText("Open current session in new window"),
    );

    await waitFor(() => expect(platform.openCalls).toHaveLength(2));
    expect(platform.openCalls[1].target).toEqual({
      kind: "session",
      id: "thread-1",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ceiling refusal", () => {
  it("refuses the 13th window with a clear non-blocking status message", async () => {
    const { manager, platform } = await makeManager();
    for (let index = 0; index < MAX_WINDOWS - 1; index += 1) {
      const result = await manager.open({ kind: "session", id: `sess-${index}` });
      expect(result.kind).toBe("opened");
    }
    expect(manager.getView().windows).toHaveLength(MAX_WINDOWS);
    const opensAtCeiling = platform.openCalls.length;

    render(<SidebarHarness manager={manager} />);
    openRowMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Open in new window" }),
    );

    expect(
      await screen.findByText(/At most 12 windows can be open\./),
    ).toBeTruthy();
    expect(platform.openCalls).toHaveLength(opensAtCeiling);
    expect(manager.getView().windows).toHaveLength(MAX_WINDOWS);
  });
});

describe("web single-window degradation", () => {
  it("disables the sidebar action with the stated reason and leaves the target alone", async () => {
    const platform = new FakePlatform();
    platform.multiWindow = false;
    platform.reason = "The browser manages one window.";
    const { manager } = await makeManager(platform);
    render(<SidebarHarness manager={manager} />);

    openRowMenu();
    const item = screen.getByRole("menuitem", {
      name: "Open in new window",
    }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(item.title).toBe("The browser manages one window.");
    expect(screen.getByText("The browser manages one window.")).toBeTruthy();

    fireEvent.click(item);
    expect(platform.openCalls).toHaveLength(0);
    expect(manager.getView().windows[0].target).toEqual({ kind: "home" });
  });

  it("disables the palette command with the stated reason", async () => {
    const platform = new FakePlatform();
    platform.multiWindow = false;
    platform.reason = "The browser manages one window.";
    const { manager } = await makeManager(platform);
    const onClose = vi.fn();
    render(<PaletteHarness manager={manager} onClose={onClose} />);

    expect(
      screen
        .getAllByText("The browser manages one window.")
        .length,
    ).toBeGreaterThan(0);
    fireEvent.click(
      screen.getByText("Open current session in new window"),
    );
    expect(platform.openCalls).toHaveLength(0);
    expect(manager.getView().windows[0].target).toEqual({ kind: "home" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("three-width reachability", () => {
  it.each([320, 768, 1440] as const)(
    "keeps sidebar and palette entry points reachable at %ipx",
    async (width) => {
      setWidth(width);
      const { manager } = await makeManager();

      const sidebar = render(<SidebarHarness manager={manager} />);
      openRowMenu();
      const item = screen.getByRole("menuitem", {
        name: "Open in new window",
      }) as HTMLButtonElement;
      expect(item.disabled).toBe(false);
      sidebar.unmount();

      render(<PaletteHarness manager={manager} onClose={noop} />);
      expect(
        screen.getByText("Open current session in new window"),
      ).toBeTruthy();
    },
  );
});
