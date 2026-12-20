import { describe, expect, it } from "vitest";

import {
  MIN_WINDOW_WIDTH,
  WINDOW_STATE_KEY,
  type DisplayInfo,
  type StateStore,
} from "./types";
import {
  clampBounds,
  defaultWindowState,
  displayForBounds,
  isReachableOn,
  normalizeWindowState,
  restoreWindowState,
  saveWindowState,
} from "./windowState";

const primary: DisplayInfo = {
  id: "primary",
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
};
const secondary: DisplayInfo = {
  id: "secondary",
  workArea: { x: 1920, y: 0, width: 1280, height: 1024 },
};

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

describe("defaultWindowState", () => {
  it("centers the default size on the primary display", () => {
    const state = defaultWindowState([primary, secondary]);
    expect(state.bounds).toEqual({
      x: (1920 - 1440) / 2,
      y: (1080 - 900) / 2,
      width: 1440,
      height: 900,
    });
    expect(state.maximized).toBe(false);
    expect(state.displayId).toBe("primary");
  });

  it("keeps the minimum width on a display narrower than it", () => {
    const tiny: DisplayInfo = {
      id: "tiny",
      workArea: { x: 0, y: 0, width: 320, height: 600 },
    };
    const state = defaultWindowState([tiny]);
    expect(state.bounds.width).toBe(MIN_WINDOW_WIDTH);
    expect(state.bounds.x).toBe(0);
    expect(state.bounds.height).toBe(600);
  });

  it("has usable defaults when the host reports no displays", () => {
    const state = defaultWindowState([]);
    expect(state.bounds.width).toBe(1440);
    expect(state.bounds.height).toBe(900);
    expect(state.displayId).toBeNull();
  });
});

describe("normalizeWindowState", () => {
  it("restores reachable bounds on the display they were on", () => {
    const saved = {
      bounds: { x: 2000, y: 100, width: 1200, height: 800 },
      maximized: true,
      displayId: "secondary",
    };
    const state = normalizeWindowState(saved, [primary, secondary]);
    expect(state).toEqual(saved);
  });

  it("recenters off-screen bounds on a display that exists", () => {
    const saved = {
      bounds: { x: 9000, y: 9000, width: 1000, height: 700 },
      maximized: false,
      displayId: "primary",
    };
    const state = normalizeWindowState(saved, [primary, secondary]);
    expect(state.bounds).toEqual({
      x: 460,
      y: 190,
      width: 1000,
      height: 700,
    });
    expect(state.displayId).toBe("primary");
    expect(isReachableOn(state.bounds, primary)).toBe(true);
  });

  it("reopens on the last display when another monitor is gone", () => {
    const saved = {
      bounds: { x: 2000, y: 100, width: 1200, height: 800 },
      maximized: false,
      displayId: "secondary",
    };
    const state = normalizeWindowState(saved, [primary]);
    expect(state.displayId).toBe("primary");
    expect(isReachableOn(state.bounds, primary)).toBe(true);
  });

  it("clamps a window narrower than the minimum", () => {
    const saved = {
      bounds: { x: 100, y: 100, width: 200, height: 400 },
      maximized: false,
      displayId: "primary",
    };
    const state = normalizeWindowState(saved, [primary]);
    expect(state.bounds.width).toBe(MIN_WINDOW_WIDTH);
    expect(state.bounds.x).toBe(100);
  });

  it("clamps a window larger than its display into the work area", () => {
    const saved = {
      bounds: { x: -200, y: -100, width: 4000, height: 3000 },
      maximized: false,
      displayId: "primary",
    };
    const state = normalizeWindowState(saved, [primary]);
    expect(state.bounds).toEqual({
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
    });
  });

  it("moves a partly hidden window fully onto the display it is most on", () => {
    const saved = {
      bounds: { x: 1800, y: 900, width: 800, height: 600 },
      maximized: false,
      displayId: null,
    };
    const state = normalizeWindowState(saved, [primary, secondary]);
    expect(state.displayId).toBe("secondary");
    expect(state.bounds.x).toBeGreaterThanOrEqual(1920);
    expect(state.bounds.y + state.bounds.height).toBeLessThanOrEqual(1024);
  });

  it("keeps maximized only as a boolean the host wrote", () => {
    const state = normalizeWindowState(
      { bounds: { x: 10, y: 10, width: 800, height: 600 }, maximized: "yes" },
      [primary],
    );
    expect(state.maximized).toBe(false);
  });

  it("falls back to defaults for a corrupt value", () => {
    for (const raw of [null, "nope", 42, [], { bounds: "x" }, { bounds: { x: "a" } }]) {
      expect(normalizeWindowState(raw, [primary])).toEqual(
        defaultWindowState([primary]),
      );
    }
  });
});

describe("restoreWindowState and saveWindowState", () => {
  it("round-trips a window through the store", () => {
    const store = memoryStore();
    const state = normalizeWindowState(
      {
        bounds: { x: 1950, y: 20, width: 1000, height: 700 },
        maximized: true,
        displayId: "secondary",
      },
      [primary, secondary],
    );
    saveWindowState(store, state);
    expect(restoreWindowState(store, [primary, secondary])).toEqual(state);
  });

  it("falls back to defaults for corrupt stored JSON", () => {
    for (const [key, value] of [
      [WINDOW_STATE_KEY, "{not json"],
      [WINDOW_STATE_KEY, JSON.stringify({ bounds: null })],
    ] as const) {
      const store = memoryStore({ [key]: value });
      expect(restoreWindowState(store, [primary])).toEqual(
        defaultWindowState([primary]),
      );
    }
  });

  it("has a default when nothing was stored", () => {
    expect(restoreWindowState(memoryStore(), [primary])).toEqual(
      defaultWindowState([primary]),
    );
  });
});

describe("geometry helpers", () => {
  it("clamps to a work area and never below the minimum width", () => {
    expect(
      clampBounds(
        { x: -50, y: -50, width: 100, height: 100 },
        { x: 0, y: 0, width: 1920, height: 1080 },
      ),
    ).toEqual({ x: 0, y: 0, width: MIN_WINDOW_WIDTH, height: 100 });
  });

  it("picks the display with the largest overlap", () => {
    expect(
      displayForBounds(
        { x: 1900, y: 10, width: 600, height: 400 },
        [primary, secondary],
      )?.id,
    ).toBe("secondary");
    expect(
      displayForBounds({ x: 100, y: 100, width: 600, height: 400 }, [
        primary,
        secondary,
      ])?.id,
    ).toBe("primary");
    expect(
      displayForBounds({ x: 9000, y: 9000, width: 600, height: 400 }, [
        primary,
        secondary,
      ]),
    ).toBeNull();
  });

  it("counts a window reachable only when enough of it is visible", () => {
    expect(
      isReachableOn({ x: 1900, y: 10, width: 600, height: 400 }, secondary),
    ).toBe(true);
    expect(
      isReachableOn({ x: -590, y: 10, width: 600, height: 400 }, primary),
    ).toBe(false);
  });
});
