/**
 * Window target hydration (DESK-27 follow-up): reading a labelled window's
 * persisted Session/file target, falling back to home for missing/corrupt
 * state, and updating only that window's target without losing geometry.
 */

import { describe, expect, it } from "vitest";

import { LAYOUT_VERSION, WINDOW_LAYOUT_KEY } from "./layoutSnapshot";
import { WindowLifecycle } from "./lifecycle";
import {
  hydrateWindowTarget,
  persistWindowTarget,
  persistedTargetForLabel,
  readWindowTarget,
  updateSnapshotTarget,
} from "./targetHydration";
import type {
  WindowCapabilities,
  WindowOpenOutcome,
  WindowOpenSpec,
  WindowPlatform,
} from "./platform";
import { HOME_TARGET, type WindowTarget } from "./targets";
import type { DisplayInfo, StateStore } from "./types";

const NOW = "2026-12-20T10:00:00.000Z";

const primary: DisplayInfo = {
  id: "primary",
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
};

const savedWindow = {
  label: "win-2",
  target: { kind: "session", id: "sess-2" },
  state: {
    bounds: { x: 120, y: 80, width: 1000, height: 700 },
    maximized: true,
    displayId: "primary",
  },
};

function snapshot(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: LAYOUT_VERSION,
    windows: [savedWindow],
    activeLabel: "win-2",
    behavior: "keep",
    savedAt: NOW,
    ...overrides,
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
  constructor(private readonly label: string | null) {}
  capabilities(): WindowCapabilities {
    return { multiWindow: true, reason: null };
  }
  async currentWindowLabel() {
    return this.label;
  }
  async listDisplays() {
    return [primary];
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

describe("reading a window's persisted target", () => {
  it("hydrates the Session target recorded for the current label", () => {
    const result = persistedTargetForLabel(snapshot(), "win-2");
    expect(result).toEqual({
      label: "win-2",
      target: { kind: "session", id: "sess-2" },
      source: "saved",
      savedAt: NOW,
    });
  });

  it("hydrates a file target and normalizes its path", () => {
    const raw = snapshot({
      windows: [
        {
          ...savedWindow,
          label: "win-3",
          target: { kind: "file", path: "/work/src/App.tsx" },
        },
      ],
    });
    expect(persistedTargetForLabel(raw, "win-3").target).toEqual({
      kind: "file",
      path: "/work/src/App.tsx",
    });
  });

  it("falls back to home for a missing, corrupt or unknown window", () => {
    expect(persistedTargetForLabel(null, "win-2")).toMatchObject({
      target: HOME_TARGET,
      source: "missing",
    });
    expect(persistedTargetForLabel("{not json", "win-2")).toMatchObject({
      target: HOME_TARGET,
      source: "corrupt",
    });
    expect(
      persistedTargetForLabel(snapshot({ version: LAYOUT_VERSION + 1 }), "win-2"),
    ).toMatchObject({ target: HOME_TARGET, source: "corrupt" });
    expect(persistedTargetForLabel(snapshot(), "win-9")).toMatchObject({
      target: HOME_TARGET,
      source: "unknown-window",
    });
  });

  it("rejects duplicate labels instead of guessing which window wins", () => {
    const raw = snapshot({
      windows: [savedWindow, { ...savedWindow, target: { kind: "home" } }],
    });
    expect(persistedTargetForLabel(raw, "win-2")).toMatchObject({
      target: HOME_TARGET,
      source: "corrupt",
    });
  });

  it("asks the injected platform for the current label", async () => {
    const store = memoryStore({ [WINDOW_LAYOUT_KEY]: snapshot() });
    const hydrated = await hydrateWindowTarget(store, new LabelPlatform("win-2"));
    expect(hydrated.target).toEqual({ kind: "session", id: "sess-2" });
    await expect(
      hydrateWindowTarget(store, new LabelPlatform(null)),
    ).resolves.toMatchObject({ label: "main", target: HOME_TARGET });
    await expect(
      hydrateWindowTarget(store, new LabelPlatform("win-2"), "win-2"),
    ).resolves.toMatchObject({ source: "saved" });
  });
});

describe("persisting target changes", () => {
  it("updates the label's target and keeps other windows and geometry", () => {
    const other = {
      label: "win-1",
      target: { kind: "home" },
      state: {
        bounds: { x: 10, y: 20, width: 800, height: 600 },
        maximized: false,
        displayId: "display-2",
      },
    };
    const raw = snapshot({ windows: [other, savedWindow] });
    const next = updateSnapshotTarget(
      raw,
      "win-2",
      { kind: "file", path: "/work/notes.md" },
      { now: () => "2026-12-20T11:00:00.000Z" },
    );
    expect(next).not.toBeNull();
    const parsed = JSON.parse(next!);
    expect(parsed.windows[0]).toEqual(other);
    expect(parsed.windows[1]).toEqual({
      ...savedWindow,
      target: { kind: "file", path: "/work/notes.md" },
    });
    expect(parsed.activeLabel).toBe("win-2");
    expect(parsed.savedAt).toBe("2026-12-20T11:00:00.000Z");
  });

  it("appends a newly observed window label and creates a snapshot if missing", () => {
    const store = memoryStore();
    expect(
      persistWindowTarget(store, "win-2", { kind: "session", id: "sess-9" }, {
        now: () => NOW,
      }),
    ).toBe(true);
    const parsed = JSON.parse(store.getItem(WINDOW_LAYOUT_KEY)!);
    expect(parsed.version).toBe(LAYOUT_VERSION);
    expect(parsed.windows).toHaveLength(1);
    expect(parsed.windows[0]).toMatchObject({
      label: "win-2",
      target: { kind: "session", id: "sess-9" },
    });
    expect(parsed.windows[0].state.bounds.width).toBeGreaterThan(0);
  });

  it("fails closed on an empty target and never overwrites the snapshot", () => {
    const store = memoryStore({ [WINDOW_LAYOUT_KEY]: snapshot() });
    expect(
      persistWindowTarget(store, "win-2", { kind: "file", path: "  " }),
    ).toBe(false);
    expect(store.getItem(WINDOW_LAYOUT_KEY)).toBe(snapshot());
    expect(persistWindowTarget(store, "win-2", { kind: "session", id: "" })).toBe(
      false,
    );
  });

  it("replaces a corrupt snapshot only when a real target change is saved", () => {
    const store = memoryStore({ [WINDOW_LAYOUT_KEY]: "{broken" });
    expect(readWindowTarget(store, "win-2").target).toEqual(HOME_TARGET);
    expect(
      persistWindowTarget(store, "win-2", { kind: "session", id: "sess-1" }, {
        now: () => NOW,
      }),
    ).toBe(true);
    expect(persistedTargetForLabel(store.getItem(WINDOW_LAYOUT_KEY), "win-2"))
      .toMatchObject({ target: { kind: "session", id: "sess-1" }, source: "saved" });
  });
});

describe("lifecycle target updates", () => {
  it("updates a window's target and persists it for restore", async () => {
    const store = memoryStore({
      [WINDOW_LAYOUT_KEY]: snapshot(),
    });
    const manager = new WindowLifecycle(new LabelPlatform("win-2"), store, {
      now: () => NOW,
    });
    const target: WindowTarget = { kind: "file", path: "/work/readme.md" };
    expect(await manager.updateTarget("win-2", target)).toBe(true);
    expect(manager.getView().windows[0].target).toEqual(target);
    const restored = persistedTargetForLabel(
      store.getItem(WINDOW_LAYOUT_KEY),
      "win-2",
    );
    expect(restored.target).toEqual(target);
    expect(await manager.updateTarget("missing", target)).toBe(false);
    expect(await manager.updateTarget("win-2", { kind: "file", path: "" })).toBe(
      false,
    );
  });
});
