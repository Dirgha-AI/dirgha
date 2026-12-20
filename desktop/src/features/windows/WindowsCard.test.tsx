/**
 * Windows settings card (DESK-27): the same DOM at 320 / 768 / 1440, plus
 * open, focus, unsaved close, last-window behavior and the single-window web
 * degradation — all over a fake platform.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { WindowLifecycle } from "../../app/window/lifecycle";
import type {
  WindowCapabilities,
  WindowOpenOutcome,
  WindowOpenSpec,
  WindowPlatform,
} from "../../app/window/platform";
import type { DisplayInfo, StateStore } from "../../app/window/types";
import { WindowsCard } from "./WindowsCard";

const NOW = "2026-12-20T10:00:00.000Z";

const primary: DisplayInfo = {
  id: "primary",
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
};

class FakePlatform implements WindowPlatform {
  multiWindow = true;
  confirmAnswer = false;
  closeResult = true;
  focusResult = true;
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
    return [primary];
  }
  async openWindow(spec: WindowOpenSpec): Promise<WindowOpenOutcome> {
    this.openCalls.push(spec);
    return this.multiWindow
      ? { label: spec.label, created: true, reason: null }
      : { label: spec.label, created: false, reason: "single window" };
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
  }
}

function memoryStore(): StateStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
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

async function renderCard(options: {
  width?: number;
  platform?: FakePlatform;
  setup?: (manager: WindowLifecycle) => Promise<void>;
} = {}) {
  setWidth(options.width ?? 1440);
  const platform = options.platform ?? new FakePlatform();
  const manager = new WindowLifecycle(platform, memoryStore(), {
    now: () => NOW,
  });
  await manager.ensureRestored();
  if (options.setup) await options.setup(manager);
  const view = render(<WindowsCard manager={manager} />);
  return { manager, platform, view };
}

function card(): HTMLElement {
  const element = document.querySelector("[data-windows-card]");
  if (!(element instanceof HTMLElement)) {
    throw new Error("window card did not render");
  }
  return element;
}

beforeAll(() => {
  initI18n();
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
  __setLocaleForTests("en");
});

describe("width matrix", () => {
  it.each([
    [320, "compact"],
    [768, "medium"],
    [1440, "wide"],
  ] as const)("keeps every control reachable at %ipx", async (width, layout) => {
    await renderCard({ width });

    expect(card().dataset.layout).toBe(layout);
    expect(screen.getByRole("button", { name: "Open a new window" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Focus win-1" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Close win-1" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("radio", { name: /Keep Dirgha running/ }),
    ).toBeTruthy();
    expect(
      screen.getByRole("radio", { name: /Quit Dirgha/ }),
    ).toBeTruthy();
    expect(screen.getByText("win-1")).toBeTruthy();
  });
});

describe("open and focus", () => {
  it("focuses the window already showing the requested target", async () => {
    const { platform } = await renderCard({
      setup: async (manager) => {
        await manager.open({ kind: "session", id: "sess-1" });
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Focus win-2" }));

    expect(await screen.findByText(/Focused the existing window: win-2/)).toBeTruthy();
    expect(platform.focusCalls).toContain("win-2");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("opens a new window and reports its label", async () => {
    const { platform } = await renderCard({
      setup: async (manager) => {
        await manager.open({ kind: "session", id: "sess-1" });
        await manager.requestClose("win-1");
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Open a new window" }));

    expect(await screen.findByText(/New window opened: win-3/)).toBeTruthy();
    expect(platform.openCalls[platform.openCalls.length - 1].label).toBe("win-3");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});

describe("closing", () => {
  it("keeps a window whose unsaved changes the user does not discard", async () => {
    const platform = new FakePlatform();
    platform.confirmAnswer = false;
    const { manager } = await renderCard({
      platform,
      setup: async (lifecycle) => {
        await lifecycle.open({ kind: "session", id: "sess-1" });
        await lifecycle.markUnsaved("win-2", true);
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Close win-2" }));

    expect(
      await screen.findByText(/unsaved changes were not discarded/),
    ).toBeTruthy();
    expect(platform.confirmCalls).toHaveLength(1);
    expect(platform.closeCalls).toHaveLength(0);
    expect(manager.getView().windows).toHaveLength(2);
    expect(screen.getByText("win-2")).toBeTruthy();
  });

  it("closes after the user confirms discarding unsaved changes", async () => {
    const platform = new FakePlatform();
    platform.confirmAnswer = true;
    await renderCard({
      platform,
      setup: async (lifecycle) => {
        await lifecycle.open({ kind: "session", id: "sess-1" });
        await lifecycle.markUnsaved("win-2", true);
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Close win-2" }));

    expect(await screen.findByText(/Window closed: win-2/)).toBeTruthy();
    expect(platform.closeCalls).toEqual(["win-2"]);
    expect(screen.queryByText("win-2")).toBeNull();
  });
});

describe("the last window", () => {
  it("quits when the setting says quit", async () => {
    const { platform } = await renderCard();

    fireEvent.click(screen.getByRole("radio", { name: /Quit Dirgha/ }));
    expect(
      await screen.findByText("The last window will quit Dirgha."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close win-1" }));

    expect(
      await screen.findByText(/Closed the last window. Dirgha is quitting./),
    ).toBeTruthy();
    expect(platform.quitCalls).toBe(1);
  });

  it("keeps running when the setting says keep", async () => {
    const { platform } = await renderCard();

    fireEvent.click(screen.getByRole("button", { name: "Close win-1" }));

    expect(
      await screen.findByText(/Closed the last window. Dirgha keeps running./),
    ).toBeTruthy();
    expect(platform.quitCalls).toBe(0);
    expect(screen.getByText(/No windows are open/)).toBeTruthy();
  });
});

describe("the web build", () => {
  it("explains the single window instead of offering dead buttons", async () => {
    const platform = new FakePlatform();
    platform.multiWindow = false;
    const { manager } = await renderCard({ platform });

    expect(manager.getView().multiWindow).toBe(false);
    expect(
      screen.getByRole("note").textContent,
    ).toContain("single browser window");
    expect(
      (screen.getByRole("button", { name: "Open a new window" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Close main" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByText("main")).toBeTruthy();
  });
});
