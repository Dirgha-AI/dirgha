/**
 * Multi-window lifecycle (DESK-27): open/focus dedupe, unsaved close
 * confirmation, the last-window setting and the view contract, all over a
 * fake window platform.
 */

import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_LAST_WINDOW_BEHAVIOR,
  WINDOW_LAYOUT_KEY,
  parseLayoutSnapshot,
} from "./layoutSnapshot";
import { WindowLifecycle, MAX_WINDOWS } from "./lifecycle";
import type {
  WindowCapabilities,
  WindowOpenOutcome,
  WindowOpenSpec,
  WindowPlatform,
} from "./platform";
import type { DisplayInfo, StateStore, WindowState } from "./types";

const primary: DisplayInfo = {
  id: "primary",
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
};

const NOW = "2026-12-20T10:00:00.000Z";

class FakeWindowPlatform implements WindowPlatform {
  displays: readonly DisplayInfo[] = [primary];
  multiWindow = true;
  confirmAnswer = true;
  failOpen = false;
  closeResult = true;
  focusResult = true;
  quitError: unknown = null;
  readonly openCalls: WindowOpenSpec[] = [];
  readonly focusCalls: string[] = [];
  readonly closeCalls: string[] = [];
  readonly confirmCalls: Array<{ message: string; title: string }> = [];
  quitCalls = 0;

  capabilities(): WindowCapabilities {
    return {
      multiWindow: this.multiWindow,
      reason: this.multiWindow ? null : "The host has one window.",
    };
  }

  async listDisplays(): Promise<readonly DisplayInfo[]> {
    return this.displays;
  }

  async openWindow(spec: WindowOpenSpec): Promise<WindowOpenOutcome> {
    this.openCalls.push(spec);
    if (this.failOpen || !this.multiWindow) {
      return {
        label: spec.label,
        created: false,
        reason: this.multiWindow ? "refused" : "single window",
      };
    }
    return { label: spec.label, created: true, reason: null };
  }

  async focusWindow(label: string): Promise<boolean> {
    this.focusCalls.push(label);
    return this.focusResult;
  }

  async closeWindow(label: string): Promise<boolean> {
    this.closeCalls.push(label);
    return this.closeResult;
  }

  async confirmDiscard(message: string, title: string): Promise<boolean> {
    this.confirmCalls.push({ message, title });
    return this.confirmAnswer;
  }

  async quit(): Promise<void> {
    this.quitCalls += 1;
    if (this.quitError) throw this.quitError;
  }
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

function savedState(store: StateStore): WindowState {
  const raw = store.getItem(WINDOW_LAYOUT_KEY);
  const parsed = parseLayoutSnapshot(raw, [primary]);
  expect(parsed).not.toBeNull();
  return parsed!.windows[0].state;
}

describe("opening and focusing", () => {
  it("restores one home window and opens a session beside it", async () => {
    const { manager, platform } = newManager();
    const report = await manager.ensureRestored();
    expect(report).toEqual({
      source: "missing",
      restored: 1,
      behavior: DEFAULT_LAST_WINDOW_BEHAVIOR,
    });

    const result = await manager.open({ kind: "session", id: "sess-1" });
    expect(result).toEqual({ kind: "opened", label: "win-2" });
    expect(manager.getView().windows.map((window) => window.label)).toEqual([
      "win-1",
      "win-2",
    ]);
    expect(manager.getView().activeLabel).toBe("win-2");
    expect(platform.openCalls[1].target).toEqual({
      kind: "session",
      id: "sess-1",
    });
  });

  it("focuses the window already showing the same session instead of duplicating", async () => {
    const { manager, platform } = newManager();
    const first = await manager.open({ kind: "session", id: "sess-1" });
    expect(first).toEqual({ kind: "opened", label: "win-2" });
    const opensBefore = platform.openCalls.length;

    const second = await manager.open({ kind: "session", id: " sess-1 " });
    expect(second).toEqual({ kind: "focused", label: "win-2" });
    expect(platform.openCalls).toHaveLength(opensBefore);
    expect(platform.focusCalls).toContain("win-2");
    expect(manager.getView().windows).toHaveLength(2);
  });

  it("treats a trailing separator as the same file target", async () => {
    const { manager, platform } = newManager();
    expect(await manager.open({ kind: "file", path: "/work/src" })).toEqual({
      kind: "opened",
      label: "win-2",
    });
    expect(await manager.open({ kind: "file", path: "/work/src/" })).toEqual({
      kind: "focused",
      label: "win-2",
    });
    expect(platform.openCalls).toHaveLength(2);
  });

  it("opens a distinct window for a distinct target", async () => {
    const { manager } = newManager();
    expect(await manager.open({ kind: "session", id: "sess-1" })).toMatchObject({
      kind: "opened",
      label: "win-2",
    });
    expect(await manager.open({ kind: "file", path: "/work/src" })).toMatchObject({
      kind: "opened",
      label: "win-3",
    });
    expect(manager.getView().windows).toHaveLength(3);
  });

  it("serializes two opens for the same target into one window", async () => {
    const { manager, platform } = newManager();
    const [first, second] = await Promise.all([
      manager.open({ kind: "session", id: "sess-1" }),
      manager.open({ kind: "session", id: "sess-1" }),
    ]);
    expect(first.kind).toBe("opened");
    expect(second).toEqual({ kind: "focused", label: "win-2" });
    expect(manager.getView().windows).toHaveLength(2);
    expect(platform.openCalls).toHaveLength(2);
  });

  it("refuses an empty session or file target", async () => {
    const { manager, platform } = newManager();
    expect(await manager.open({ kind: "session", id: "  " })).toEqual({
      kind: "invalid",
      reason: "A window needs a Session or file.",
    });
    expect(await manager.open({ kind: "file", path: "" })).toEqual({
      kind: "invalid",
      reason: "A window needs a Session or file.",
    });
    expect(platform.openCalls).toHaveLength(1);
  });

  it("refuses past the window ceiling and changes nothing", async () => {
    const { manager } = newManager();
    for (let index = 0; index < MAX_WINDOWS - 1; index += 1) {
      const result = await manager.open({
        kind: "session",
        id: `sess-${index}`,
      });
      expect(result.kind).toBe("opened");
    }
    expect(manager.getView().windows).toHaveLength(MAX_WINDOWS);
    expect(await manager.open({ kind: "session", id: "one-more" })).toEqual({
      kind: "limit",
      reason: `At most ${MAX_WINDOWS} windows can be open.`,
    });
    expect(manager.getView().windows).toHaveLength(MAX_WINDOWS);
  });

  it("reports a host that cannot create the window without recording one", async () => {
    const platform = new FakeWindowPlatform();
    const { manager } = newManager(platform, memoryStore());
    await manager.ensureRestored();
    platform.failOpen = true;
    expect(await manager.open({ kind: "session", id: "sess-1" })).toEqual({
      kind: "failed",
      reason: "The window host did not create a window.",
    });
    expect(manager.getView().windows).toHaveLength(1);
  });

  it("returns false when focusing a window that is not open", async () => {
    const { manager } = newManager();
    expect(await manager.focus("missing")).toBe(false);
  });

  it("reports a refused focus instead of claiming it", async () => {
    const platform = new FakeWindowPlatform();
    platform.focusResult = false;
    const { manager } = newManager(platform);
    await manager.open({ kind: "session", id: "sess-1" });

    expect(await manager.focus("win-1")).toBe(false);
    expect(manager.getView().activeLabel).toBe("win-2");
    expect(await manager.open({ kind: "session", id: "sess-1" })).toEqual({
      kind: "failed",
      reason: "Could not focus the window.",
    });
    expect(manager.getView().windows).toHaveLength(2);
  });
});

describe("closing and unsaved state", () => {
  it("closes a clean window without asking", async () => {
    const { manager, platform } = newManager();
    await manager.open({ kind: "session", id: "sess-1" });
    const outcome = await manager.requestClose("win-2");
    expect(outcome).toEqual({ kind: "closed", quit: false, remaining: 1 });
    expect(platform.confirmCalls).toHaveLength(0);
    expect(platform.closeCalls).toEqual(["win-2"]);
    expect(manager.getView().activeLabel).toBe("win-1");
  });

  it("keeps a window whose unsaved changes the user does not discard", async () => {
    const { manager, platform } = newManager();
    await manager.open({ kind: "session", id: "sess-1" });
    await manager.markUnsaved("win-2", true);
    platform.confirmAnswer = false;

    expect(await manager.requestClose("win-2")).toEqual({
      kind: "cancelled",
      reason: "unsaved",
    });
    expect(platform.closeCalls).toHaveLength(0);
    expect(platform.confirmCalls).toHaveLength(1);
    expect(platform.confirmCalls[0].message).toContain("Session sess-1");
    expect(manager.getView().windows).toHaveLength(2);
  });

  it("closes after the user confirms discarding unsaved changes", async () => {
    const { manager, platform } = newManager();
    await manager.open({ kind: "file", path: "/work/notes.md" });
    await manager.markUnsaved("win-2", true);

    expect(await manager.requestClose("win-2")).toEqual({
      kind: "closed",
      quit: false,
      remaining: 1,
    });
    expect(platform.confirmCalls).toHaveLength(1);
    expect(platform.closeCalls).toEqual(["win-2"]);
  });

  it("keeps the window when the host refuses to close it", async () => {
    const { manager, platform } = newManager();
    await manager.open({ kind: "session", id: "sess-1" });
    platform.closeResult = false;
    expect(await manager.requestClose("win-2")).toEqual({
      kind: "unsupported",
      reason: "The window host could not close the window.",
    });
    expect(manager.getView().windows).toHaveLength(2);
  });

  it("asks about unsaved state passed by the caller even if not marked", async () => {
    const { manager, platform } = newManager();
    await manager.open({ kind: "session", id: "sess-1" });
    await manager.requestClose("win-2", { unsaved: true });
    expect(platform.confirmCalls).toHaveLength(1);
  });

  it("reports a close for a window that is already gone", async () => {
    const { manager } = newManager();
    await manager.ensureRestored();
    expect(await manager.requestClose("nope")).toEqual({ kind: "missing" });
  });
});

describe("the last window", () => {
  it("quits when the setting says quit", async () => {
    const { manager, platform } = newManager();
    await manager.ensureRestored();
    expect(await manager.setBehavior("quit")).toBe("quit");
    expect(await manager.requestClose("win-1")).toEqual({
      kind: "closed",
      quit: true,
      remaining: 0,
    });
    expect(platform.quitCalls).toBe(1);
    expect(manager.getView().windows).toHaveLength(0);
    expect(manager.getView().activeLabel).toBeNull();
  });

  it("stays open when the setting says keep", async () => {
    const { manager, platform } = newManager();
    await manager.ensureRestored();
    expect(manager.getView().behavior).toBe("keep");
    expect(await manager.requestClose("win-1")).toEqual({
      kind: "closed",
      quit: false,
      remaining: 0,
    });
    expect(platform.quitCalls).toBe(0);
  });

  it("does not apply the setting before the last window closes", async () => {
    const { manager, platform } = newManager();
    await manager.open({ kind: "session", id: "sess-1" });
    await manager.setBehavior("quit");
    expect(await manager.requestClose("win-2")).toMatchObject({
      kind: "closed",
      quit: false,
      remaining: 1,
    });
    expect(platform.quitCalls).toBe(0);
  });

  it("reports a quit the host refused instead of claiming success", async () => {
    const { manager, platform } = newManager();
    platform.quitError = new Error("no exit");
    await manager.ensureRestored();
    await manager.setBehavior("quit");
    expect(await manager.requestClose("win-1")).toEqual({
      kind: "closed",
      quit: false,
      remaining: 0,
    });
  });

  it("can open a window again after the last one closed", async () => {
    const { manager } = newManager();
    await manager.ensureRestored();
    await manager.requestClose("win-1");
    expect(await manager.open({ kind: "session", id: "sess-1" })).toEqual({
      kind: "opened",
      label: "win-1",
    });
  });
});

describe("the view contract", () => {
  it("caches the view until something changes", async () => {
    const { manager } = newManager();
    await manager.ensureRestored();
    const first = manager.getView();
    expect(manager.getView()).toBe(first);

    const listener = vi.fn();
    const unsubscribe = manager.subscribe(listener);
    await manager.open({ kind: "session", id: "sess-1" });
    expect(manager.getView()).not.toBe(first);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    await manager.focus("win-1");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("tracks geometry updates and persists them", async () => {
    const { manager, store } = newManager();
    await manager.ensureRestored();
    const state: WindowState = {
      bounds: { x: 40, y: 60, width: 1200, height: 800 },
      maximized: false,
      displayId: "primary",
    };
    expect(await manager.updateWindowState("win-1", state)).toBe(true);
    expect(manager.getView().windows[0].state.bounds).toEqual(state.bounds);
    expect(savedState(store).bounds).toEqual(state.bounds);
    expect(await manager.updateWindowState("missing", state)).toBe(false);
  });
});
