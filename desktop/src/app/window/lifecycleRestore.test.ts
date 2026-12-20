/**
 * Layout persistence and restore (DESK-27): a relaunch brings back the same
 * windows, targets, active window, geometry and last-window setting; a
 * missing, corrupt or foreign snapshot restores a fresh session; a
 * single-window host degrades to its one window.
 */

import { describe, expect, it } from "vitest";

import {
  DEFAULT_LAST_WINDOW_BEHAVIOR,
  LAYOUT_VERSION,
  WINDOW_LAYOUT_KEY,
  parseLayoutSnapshot,
} from "./layoutSnapshot";
import { WindowLifecycle } from "./lifecycle";
import type {
  WindowCapabilities,
  WindowOpenOutcome,
  WindowOpenSpec,
  WindowPlatform,
} from "./platform";
import type { DisplayInfo, StateStore } from "./types";

const primary: DisplayInfo = {
  id: "primary",
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
};

const NOW = "2026-12-20T10:00:00.000Z";

class FakeWindowPlatform implements WindowPlatform {
  displays: readonly DisplayInfo[] = [primary];
  multiWindow = true;
  readonly openCalls: WindowOpenSpec[] = [];

  capabilities(): WindowCapabilities {
    return { multiWindow: this.multiWindow, reason: this.multiWindow ? null : "single" };
  }
  async listDisplays() {
    return this.displays;
  }
  async openWindow(spec: WindowOpenSpec): Promise<WindowOpenOutcome> {
    this.openCalls.push(spec);
    return this.multiWindow
      ? { label: spec.label, created: true, reason: null }
      : { label: spec.label, created: false, reason: "single" };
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

function newManager(
  platform = new FakeWindowPlatform(),
  store = memoryStore(),
) {
  return {
    platform,
    store,
    manager: new WindowLifecycle(platform, store, { now: () => NOW }),
  };
}

describe("restoring a saved session", () => {
  it("restores windows, targets, active window, geometry and behavior", async () => {
    const store = memoryStore();
    const first = newManager(new FakeWindowPlatform(), store);
    await first.manager.ensureRestored();
    await first.manager.open({ kind: "session", id: "sess-1" });
    await first.manager.open({ kind: "file", path: "/work/notes.md" });
    await first.manager.focus("win-2");
    await first.manager.updateWindowState("win-2", {
      bounds: { x: 120, y: 80, width: 1000, height: 700 },
      maximized: false,
      displayId: "primary",
    });
    await first.manager.setBehavior("quit");

    const second = newManager(new FakeWindowPlatform(), store);
    const report = await second.manager.ensureRestored();
    expect(report).toEqual({ source: "saved", restored: 3, behavior: "quit" });

    const view = second.manager.getView();
    expect(view.activeLabel).toBe("win-2");
    expect(view.windows.map((window) => window.label)).toEqual([
      "win-1",
      "win-2",
      "win-3",
    ]);
    expect(view.windows[1].target).toEqual({
      kind: "session",
      id: "sess-1",
    });
    expect(view.windows[1].state.bounds).toEqual({
      x: 120,
      y: 80,
      width: 1000,
      height: 700,
    });
    // Each saved window is reopened on the host; the home window is not
    // opened a second time.
    expect(second.platform.openCalls).toHaveLength(3);
    expect(second.platform.openCalls[0].label).toBe("win-1");
    expect(second.platform.openCalls[2].label).toBe("win-3");
  });

  it("re-centers saved bounds on the displays that exist now", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: JSON.stringify({
        version: LAYOUT_VERSION,
        windows: [
          {
            label: "win-1",
            target: { kind: "home" },
            state: {
              bounds: { x: 5000, y: 4000, width: 1000, height: 700 },
              maximized: false,
              displayId: "gone",
            },
          },
        ],
        activeLabel: "win-1",
        behavior: "keep",
        savedAt: NOW,
      }),
    });
    const { manager } = newManager(undefined, store);
    const report = await manager.ensureRestored();
    expect(report.source).toBe("saved");
    const bounds = manager.getView().windows[0].state.bounds;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(1920);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(1080);
    expect(manager.getView().windows[0].state.displayId).toBe("primary");
  });

  it("opens a fresh home window when the snapshot is corrupt", async () => {
    const { manager, store } = newManager(
      undefined,
      memoryStore({ [WINDOW_LAYOUT_KEY]: "{not json" }),
    );
    expect(await manager.ensureRestored()).toEqual({
      source: "corrupt",
      restored: 1,
      behavior: DEFAULT_LAST_WINDOW_BEHAVIOR,
    });
    expect(manager.getView().windows).toHaveLength(1);
    expect(manager.getView().windows[0].target).toEqual({ kind: "home" });
    // Corruption is not written back over; the next change replaces it.
    expect(store.getItem(WINDOW_LAYOUT_KEY)).toBe("{not json");
  });

  it("treats a foreign snapshot version as corrupt", async () => {
    const { manager } = newManager(
      undefined,
      memoryStore({
        [WINDOW_LAYOUT_KEY]: JSON.stringify({
          version: 99,
          windows: [],
          behavior: "quit",
        }),
      }),
    );
    expect((await manager.ensureRestored()).source).toBe("corrupt");
  });

  it("restores a deliberately empty layout as saved and opens a home window", async () => {
    const { manager } = newManager(
      undefined,
      memoryStore({
        [WINDOW_LAYOUT_KEY]: JSON.stringify({
          version: LAYOUT_VERSION,
          windows: [],
          activeLabel: null,
          behavior: "keep",
          savedAt: NOW,
        }),
      }),
    );
    expect(await manager.ensureRestored()).toEqual({
      source: "saved",
      restored: 1,
      behavior: "keep",
    });
    expect(manager.getView().windows[0].target).toEqual({ kind: "home" });
  });

  it("starts over when the host cannot reopen any saved window", async () => {
    const platform = new FakeWindowPlatform();
    platform.multiWindow = true;
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: JSON.stringify({
        version: LAYOUT_VERSION,
        windows: [
          {
            label: "old",
            target: { kind: "session", id: "sess-1" },
            state: {
              bounds: { x: 0, y: 0, width: 900, height: 700 },
              maximized: false,
              displayId: null,
            },
          },
        ],
        activeLabel: "old",
        behavior: "keep",
        savedAt: NOW,
      }),
    });
    platform.openWindow = async () => ({
      label: "old",
      created: false,
      reason: "refused",
    });
    const { manager } = newManager(platform, store);
    const report = await manager.ensureRestored();
    // The refused window is not recorded; a home window is also refused.
    expect(report).toEqual({ source: "saved", restored: 0, behavior: "keep" });
    expect(manager.getView().windows).toHaveLength(0);
  });

  it("restores the last-window setting even without windows", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: JSON.stringify({
        version: LAYOUT_VERSION,
        windows: [
          {
            label: "win-1",
            target: { kind: "home" },
            state: {
              bounds: { x: 0, y: 0, width: 900, height: 700 },
              maximized: false,
              displayId: null,
            },
          },
        ],
        activeLabel: "win-1",
        behavior: "quit",
        savedAt: NOW,
      }),
    });
    const { manager } = newManager(undefined, store);
    await manager.ensureRestored();
    expect(manager.getView().behavior).toBe("quit");
  });

  it("restore is idempotent and shares one promise", async () => {
    const { manager, platform } = newManager();
    const [first, second] = await Promise.all([
      manager.ensureRestored(),
      manager.ensureRestored(),
    ]);
    expect(first).toEqual(second);
    expect(platform.openCalls).toHaveLength(1);
  });
});

describe("single-window hosts (the web build)", () => {
  it("adopts the one host window and degrades open to a target switch", async () => {
    const platform = new FakeWindowPlatform();
    platform.multiWindow = false;
    const store = memoryStore();
    const manager = new WindowLifecycle(platform, store, { now: () => NOW });

    expect(await manager.ensureRestored()).toEqual({
      source: "missing",
      restored: 1,
      behavior: DEFAULT_LAST_WINDOW_BEHAVIOR,
    });
    expect(manager.getView().multiWindow).toBe(false);
    expect(manager.getView().multiWindowReason).toBe("single");

    expect(await manager.open({ kind: "session", id: "sess-1" })).toEqual({
      kind: "degraded",
      label: "main",
      reason: "single",
    });
    expect(manager.getView().windows).toHaveLength(1);
    expect(manager.getView().windows[0].target).toEqual({
      kind: "session",
      id: "sess-1",
    });
    // The host's window was never created by the manager.
    expect(platform.openCalls).toHaveLength(0);
  });

  it("collapses a saved multi-window layout to the one window", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: JSON.stringify({
        version: LAYOUT_VERSION,
        windows: [
          {
            label: "win-1",
            target: { kind: "session", id: "sess-1" },
            state: {
              bounds: { x: 10, y: 10, width: 1200, height: 800 },
              maximized: false,
              displayId: "primary",
            },
          },
          {
            label: "win-2",
            target: { kind: "file", path: "/work/notes.md" },
            state: {
              bounds: { x: 40, y: 40, width: 1000, height: 700 },
              maximized: false,
              displayId: "primary",
            },
          },
        ],
        activeLabel: "win-2",
        behavior: "quit",
        savedAt: NOW,
      }),
    });
    const platform = new FakeWindowPlatform();
    platform.multiWindow = false;
    const manager = new WindowLifecycle(platform, store, { now: () => NOW });
    const report = await manager.ensureRestored();
    expect(report).toEqual({ source: "single-window", restored: 1, behavior: "quit" });
    expect(manager.getView().windows).toHaveLength(1);
    expect(manager.getView().windows[0].label).toBe("main");
    expect(manager.getView().activeLabel).toBe("main");
    expect(manager.getView().windows[0].target).toEqual({
      kind: "session",
      id: "sess-1",
    });
  });

  it("does not claim to close a window the browser owns", async () => {
    const platform = new FakeWindowPlatform();
    platform.multiWindow = false;
    platform.closeWindow = async () => false;
    const manager = new WindowLifecycle(platform, memoryStore(), {
      now: () => NOW,
    });
    await manager.ensureRestored();
    expect(await manager.requestClose("main")).toEqual({
      kind: "unsupported",
      reason: "single",
    });
    expect(manager.getView().windows).toHaveLength(1);
  });
});

describe("strict snapshot parsing", () => {
  it("rejects duplicate labels, empty targets and missing state", () => {
    const state = {
      bounds: { x: 0, y: 0, width: 900, height: 700 },
      maximized: false,
      displayId: null,
    };
    const base = {
      version: LAYOUT_VERSION,
      activeLabel: "a",
      behavior: "keep",
      savedAt: NOW,
    };
    const window = (label: string, target: unknown) => ({
      label,
      target,
      state,
    });

    expect(
      parseLayoutSnapshot(
        JSON.stringify({
          ...base,
          windows: [
            window("a", { kind: "home" }),
            window("a", { kind: "home" }),
          ],
        }),
        [primary],
      ),
    ).toBeNull();
    expect(
      parseLayoutSnapshot(
        JSON.stringify({
          ...base,
          windows: [window("a", { kind: "session", id: " " })],
        }),
        [primary],
      ),
    ).toBeNull();
    expect(
      parseLayoutSnapshot(
        JSON.stringify({
          ...base,
          windows: [{ label: "a", target: { kind: "home" } }],
        }),
        [primary],
      ),
    ).toBeNull();
    expect(parseLayoutSnapshot(null, [primary])).toBeNull();
  });

  it("falls back for an unknown behavior and a missing active label", () => {
    const parsed = parseLayoutSnapshot(
      JSON.stringify({
        version: LAYOUT_VERSION,
        windows: [
          {
            label: "a",
            target: { kind: "home" },
            state: {
              bounds: { x: 0, y: 0, width: 900, height: 700 },
              maximized: false,
              displayId: null,
            },
          },
        ],
        activeLabel: "gone",
        behavior: "explode",
        savedAt: NOW,
      }),
      [primary],
    );
    expect(parsed?.activeLabel).toBe("a");
    expect(parsed?.behavior).toBe(DEFAULT_LAST_WINDOW_BEHAVIOR);
  });
});
