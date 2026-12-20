/**
 * Multi-window lifecycle evidence (DESK-27).
 *
 * The other window tests use a host that only records calls. This one models
 * a real host: a set of open windows, each with its own target and geometry,
 * which can be focused and closed independently. Over that host it proves
 * that a second window is a real, independent window:
 *  - each window keeps its own active Session and layout,
 *  - closing one leaves the other's layout untouched (and persisted),
 *  - a crash + relaunch restores every window from the persisted layout.
 *
 * What is NOT here: hydrating a freshly opened window's UI from its persisted
 * target. That is the open PR #264's job; on main the manager records and
 * persists the target but the new window's renderer side is not wired yet.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { WINDOW_LAYOUT_KEY, parseLayoutSnapshot } from "../../app/window/layoutSnapshot";
import { WindowLifecycle } from "../../app/window/lifecycle";
import type {
  WindowCapabilities,
  WindowOpenOutcome,
  WindowOpenSpec,
  WindowPlatform,
} from "../../app/window/platform";
import type { WindowTarget } from "../../app/window/targets";
import type {
  DisplayInfo,
  StateStore,
  WindowBounds,
  WindowState,
} from "../../app/window/types";
import { WindowsCard } from "./WindowsCard";

const NOW = "2026-12-20T10:00:00.000Z";

const primary: DisplayInfo = {
  id: "primary",
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
};

interface HostWindow {
  label: string;
  target: WindowTarget;
  bounds: WindowBounds | null;
  maximized: boolean;
  displayId: string | null;
  title: string;
}

/**
 * A host that actually holds several windows. Opening adds one, focusing
 * raises one, closing removes one - so tests can assert the second window
 * exists as its own window instead of trusting an array of calls.
 */
class MultiWindowHost implements WindowPlatform {
  multiWindow = true;
  reason: string | null = null;
  confirmAnswer = true;
  focusResult = true;
  closeResult = true;
  focused: string | null = null;
  quitCalls = 0;
  readonly windows = new Map<string, HostWindow>();
  readonly events: string[] = [];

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
    if (!this.multiWindow) {
      return {
        label: spec.label,
        created: false,
        reason: this.reason ?? "The host has one window.",
      };
    }
    if (this.windows.has(spec.label)) {
      return { label: spec.label, created: false, reason: "duplicate label" };
    }
    this.windows.set(spec.label, { ...spec });
    this.events.push(`open:${spec.label}`);
    return { label: spec.label, created: true, reason: null };
  }

  async focusWindow(label: string): Promise<boolean> {
    if (!this.focusResult || !this.windows.has(label)) return false;
    this.focused = label;
    this.events.push(`focus:${label}`);
    return true;
  }

  async closeWindow(label: string): Promise<boolean> {
    if (!this.closeResult || !this.windows.delete(label)) return false;
    this.events.push(`close:${label}`);
    return true;
  }

  async confirmDiscard(): Promise<boolean> {
    return this.confirmAnswer;
  }

  async quit(): Promise<void> {
    this.quitCalls += 1;
  }

  labels(): string[] {
    return [...this.windows.keys()];
  }
}

function memoryStore(): StateStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

function newManager(
  host: MultiWindowHost = new MultiWindowHost(),
  store: StateStore = memoryStore(),
) {
  return {
    host,
    store,
    manager: new WindowLifecycle(host, store, { now: () => NOW }),
  };
}

function savedLayout(store: StateStore) {
  const parsed = parseLayoutSnapshot(store.getItem(WINDOW_LAYOUT_KEY), [primary]);
  expect(parsed).not.toBeNull();
  return parsed!;
}

function windowState(bounds: WindowBounds, maximized = false): WindowState {
  return { bounds, maximized, displayId: "primary" };
}

beforeAll(() => {
  initI18n();
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  __setLocaleForTests("en");
});

describe("a real second window", () => {
  it("opens a second host window with its own target and leaves the first alone", async () => {
    const { manager, host, store } = newManager();
    await manager.ensureRestored();
    expect(host.labels()).toEqual(["win-1"]);

    expect(await manager.open({ kind: "session", id: "sess-1" })).toEqual({
      kind: "opened",
      label: "win-2",
    });

    expect(host.labels()).toEqual(["win-1", "win-2"]);
    expect(host.windows.get("win-1")?.target).toEqual({ kind: "home" });
    expect(host.windows.get("win-2")?.target).toEqual({
      kind: "session",
      id: "sess-1",
    });
    const view = manager.getView();
    expect(view.windows.map((window) => window.target)).toEqual([
      { kind: "home" },
      { kind: "session", id: "sess-1" },
    ]);
    expect(view.activeLabel).toBe("win-2");
    expect(savedLayout(store).windows.map((window) => window.target)).toEqual([
      { kind: "home" },
      { kind: "session", id: "sess-1" },
    ]);
  });

  it("keeps each window's layout independent", async () => {
    const { manager, store } = newManager();
    await manager.ensureRestored();
    await manager.open({ kind: "session", id: "sess-1" });
    const first = windowState({ x: 20, y: 30, width: 1000, height: 700 });
    const second = windowState({ x: 200, y: 150, width: 900, height: 600 }, true);

    expect(await manager.updateWindowState("win-1", first)).toBe(true);
    expect(await manager.updateWindowState("win-2", second)).toBe(true);

    const view = manager.getView();
    expect(view.windows[0].state.bounds).toEqual(first.bounds);
    expect(view.windows[1].state.bounds).toEqual(second.bounds);
    expect(view.windows[1].state.maximized).toBe(true);

    // Activating one window changes neither window's target or geometry.
    expect(await manager.focus("win-1")).toBe(true);
    expect(manager.getView().activeLabel).toBe("win-1");
    expect(manager.getView().windows[1].target).toEqual({
      kind: "session",
      id: "sess-1",
    });

    const saved = savedLayout(store);
    expect(saved.windows.map((window) => window.state.bounds)).toEqual([
      first.bounds,
      second.bounds,
    ]);
    expect(saved.activeLabel).toBe("win-1");
  });

  it("keeps unsaved state per window and never persists it", async () => {
    const { manager, store } = newManager();
    await manager.open({ kind: "session", id: "sess-1" });
    await manager.markUnsaved("win-2", true);

    expect(manager.getView().windows.map((window) => window.unsaved)).toEqual([
      false,
      true,
    ]);
    expect(JSON.stringify(savedLayout(store))).not.toContain("unsaved");

    const relaunch = newManager(undefined, store);
    await relaunch.manager.ensureRestored();
    expect(
      relaunch.manager.getView().windows.map((window) => window.unsaved),
    ).toEqual([false, false]);
  });

  it("focuses the window that already shows a target instead of opening a third", async () => {
    const { manager, host } = newManager();
    await manager.open({ kind: "session", id: "sess-1" });
    await manager.open({ kind: "file", path: "/work/notes.md" });
    expect(host.labels()).toHaveLength(3);

    expect(await manager.open({ kind: "session", id: "sess-1" })).toEqual({
      kind: "focused",
      label: "win-2",
    });
    expect(host.labels()).toHaveLength(3);
    expect(host.focused).toBe("win-2");
    expect(manager.getView().activeLabel).toBe("win-2");
    expect(
      manager.getView().windows.find((window) => window.label === "win-3")
        ?.target,
    ).toEqual({ kind: "file", path: "/work/notes.md" });
  });
});

describe("closing one of several windows", () => {
  it("keeps the other window's layout and persists only it", async () => {
    const { manager, host, store } = newManager();
    await manager.open({ kind: "session", id: "sess-1" });
    const first = windowState({ x: 20, y: 30, width: 1000, height: 700 });
    await manager.updateWindowState("win-1", first);

    expect(await manager.requestClose("win-2")).toEqual({
      kind: "closed",
      quit: false,
      remaining: 1,
    });

    expect(host.labels()).toEqual(["win-1"]);
    const view = manager.getView();
    expect(view.windows).toHaveLength(1);
    expect(view.windows[0].target).toEqual({ kind: "home" });
    expect(view.windows[0].state.bounds).toEqual(first.bounds);
    expect(view.activeLabel).toBe("win-1");

    const saved = savedLayout(store);
    expect(saved.windows).toHaveLength(1);
    expect(saved.windows[0].label).toBe("win-1");
    expect(saved.windows[0].state.bounds).toEqual(first.bounds);
    expect(saved.activeLabel).toBe("win-1");
  });
});

describe("crash and relaunch", () => {
  it("restores every window's target and layout from the persisted snapshot", async () => {
    const store = memoryStore();
    const first = newManager(undefined, store);
    await first.manager.ensureRestored();
    await first.manager.open({ kind: "session", id: "sess-1" });
    await first.manager.open({ kind: "file", path: "/work/notes.md" });
    const bounds: WindowBounds[] = [
      { x: 20, y: 30, width: 1000, height: 700 },
      { x: 200, y: 150, width: 900, height: 600 },
      { x: 400, y: 260, width: 800, height: 500 },
    ];
    for (const [index, label] of ["win-1", "win-2", "win-3"].entries()) {
      await first.manager.updateWindowState(label, windowState(bounds[index]));
    }
    await first.manager.focus("win-2");
    await first.manager.setBehavior("quit");

    // No graceful quit: the next process reads whatever was last saved.
    const second = newManager(undefined, store);
    expect(await second.manager.ensureRestored()).toEqual({
      source: "saved",
      restored: 3,
      behavior: "quit",
    });

    const view = second.manager.getView();
    expect(view.windows.map((window) => window.label)).toEqual([
      "win-1",
      "win-2",
      "win-3",
    ]);
    expect(view.windows.map((window) => window.target)).toEqual([
      { kind: "home" },
      { kind: "session", id: "sess-1" },
      { kind: "file", path: "/work/notes.md" },
    ]);
    expect(view.windows.map((window) => window.state.bounds)).toEqual(bounds);
    expect(view.activeLabel).toBe("win-2");

    // The new host really holds the reopened windows, each with its own
    // target and geometry.
    expect(second.host.labels()).toEqual(["win-1", "win-2", "win-3"]);
    expect(second.host.windows.get("win-2")?.target).toEqual({
      kind: "session",
      id: "sess-1",
    });
    expect(second.host.windows.get("win-3")?.bounds).toEqual(bounds[2]);
  });
});

describe("the settings card over two windows", () => {
  it("lists both windows and closing one leaves the other", async () => {
    const { manager, host } = newManager();
    await manager.ensureRestored();
    await manager.open({ kind: "session", id: "sess-1" });
    await manager.updateWindowState(
      "win-1",
      windowState({ x: 20, y: 30, width: 1000, height: 700 }),
    );

    render(<WindowsCard manager={manager} />);
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByTitle("Home")).toBeTruthy();
    expect(within(rows[1]).getByTitle("Session sess-1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close win-2" }));

    expect(await screen.findByText(/Window closed: win-2/)).toBeTruthy();
    const remaining = screen.getAllByRole("listitem");
    expect(remaining).toHaveLength(1);
    expect(within(remaining[0]).getByText("win-1")).toBeTruthy();
    expect(within(remaining[0]).getByTitle("Home")).toBeTruthy();
    expect(host.labels()).toEqual(["win-1"]);
  });
});
