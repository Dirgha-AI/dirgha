import { describe, expect, it } from "vitest";

import { addWorkspaceRoot } from "./multiRoot";
import {
  SESSION_VERSION,
  SessionRecovery,
  defaultSessionSnapshot,
  parseSessionSnapshot,
} from "./recovery";
import { SESSION_STATE_KEY, type DisplayInfo, type StateStore } from "./types";
import { defaultWindowState } from "./windowState";

const displays: DisplayInfo[] = [
  { id: "primary", workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
];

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

function session() {
  const roots = addWorkspaceRoot(
    addWorkspaceRoot({ roots: [], activeRootId: null }, "/work/repo"),
    "/work/docs",
  );
  return {
    windows: [
      { label: "main", state: defaultWindowState(displays) },
      {
        label: "second",
        state: {
          bounds: { x: 100, y: 50, width: 800, height: 600 },
          maximized: true,
          displayId: "primary",
        },
      },
    ],
    roots: roots.roots,
    activeRootId: roots.activeRootId,
  };
}

describe("SessionRecovery", () => {
  it("restores windows and roots in a new process after a flush", () => {
    const store = memoryStore();
    const before = new SessionRecovery(store, () => displays, () => "2026-12-19T00:00:00Z");
    before.capture(session());
    expect(before.flush()).toBe(true);

    // A kill loses the process; a new one reads the same store.
    const after = new SessionRecovery(store, () => displays);
    const restored = after.restore();
    expect(restored.source).toBe("saved");
    expect(restored.snapshot.version).toBe(SESSION_VERSION);
    expect(restored.snapshot.windows.map((window) => window.label)).toEqual([
      "main",
      "second",
    ]);
    expect(restored.snapshot.windows[1].state.maximized).toBe(true);
    expect(restored.snapshot.roots.map((root) => root.name)).toEqual([
      "repo",
      "docs",
    ]);
    expect(restored.snapshot.activeRootId).toBe("/work/docs");
    expect(restored.snapshot.savedAt).toBe("2026-12-19T00:00:00Z");
  });

  it("keeps the last written snapshot when the process dies before a flush", () => {
    const store = memoryStore();
    const recovery = new SessionRecovery(store, () => displays);
    recovery.capture(session());
    recovery.flush();
    const written = store.getItem(SESSION_STATE_KEY);

    recovery.capture({ ...session(), windows: [] });
    // No flush: the capture stays in memory and dies with the process.
    expect(new SessionRecovery(store, () => displays).restore().source).toBe(
      "saved",
    );
    expect(store.getItem(SESSION_STATE_KEY)).toBe(written);
  });

  it("does not write when nothing was captured", () => {
    const recovery = new SessionRecovery(memoryStore(), () => displays);
    expect(recovery.flush()).toBe(false);
  });

  it("falls back to defaults when nothing was saved", () => {
    const restored = new SessionRecovery(memoryStore(), () => displays).restore();
    expect(restored.source).toBe("missing");
    expect(restored.snapshot).toEqual(defaultSessionSnapshot(displays));
  });

  it("falls back to defaults for a corrupt snapshot instead of crashing", () => {
    for (const corrupt of [
      "{not json",
      "null",
      JSON.stringify({ version: SESSION_VERSION, windows: "nope" }),
      JSON.stringify({ version: SESSION_VERSION, windows: [{ label: "" }] }),
      JSON.stringify({
        version: SESSION_VERSION,
        windows: [
          {
            label: "main",
            state: {
              bounds: { x: 0, y: 0, width: 800, height: 600 },
              maximized: false,
              displayId: "primary",
            },
          },
        ],
        roots: [{ id: 1 }],
      }),
      JSON.stringify({ version: 999, windows: [] }),
    ]) {
      const restored = new SessionRecovery(
        memoryStore({ [SESSION_STATE_KEY]: corrupt }),
        () => displays,
      ).restore();
      expect(restored.source).toBe("corrupt");
      expect(restored.snapshot).toEqual(defaultSessionSnapshot(displays));
    }
  });

  it("validates saved bounds against the displays that exist now", () => {
    const store = memoryStore();
    const recovery = new SessionRecovery(store, () => displays);
    recovery.capture({
      windows: [
        {
          label: "main",
          state: {
            bounds: { x: 5000, y: 5000, width: 900, height: 700 },
            maximized: false,
            displayId: "gone",
          },
        },
      ],
      roots: [],
      activeRootId: null,
    });
    recovery.flush();

    const restored = new SessionRecovery(store, () => displays).restore();
    expect(restored.snapshot.windows[0].state).toEqual({
      bounds: { x: 510, y: 190, width: 900, height: 700 },
      maximized: false,
      displayId: "primary",
    });
  });
});

describe("parseSessionSnapshot", () => {
  it("keeps a valid active root and repairs an unknown one", () => {
    const raw = JSON.stringify({
      version: SESSION_VERSION,
      windows: [
        {
          label: "main",
          state: {
            bounds: { x: 10, y: 10, width: 800, height: 600 },
            maximized: false,
            displayId: "primary",
          },
        },
      ],
      roots: [
        { id: "/a", path: "/a", name: "a", settings: {} },
        { id: "/b", path: "/b", name: "b", settings: {} },
      ],
      activeRootId: "/b",
      savedAt: "now",
    });
    expect(parseSessionSnapshot(raw, displays)?.activeRootId).toBe("/b");
    const repaired = JSON.parse(raw);
    repaired.activeRootId = "/gone";
    expect(parseSessionSnapshot(JSON.stringify(repaired), displays)?.activeRootId).toBe(
      "/a",
    );
  });
});
