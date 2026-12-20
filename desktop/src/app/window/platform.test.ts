/**
 * The window platform boundary (DESK-27): the web build reports its single
 * window honestly, confirmation fails closed when no dialog exists, and the
 * factory picks the native adapter only inside the Tauri shell.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createWebWindowPlatform,
  isTauriHost,
  WEB_SINGLE_WINDOW_REASON,
} from "./platform";
import { createWindowPlatform } from "./tauriPlatform";
import { HOME_TARGET } from "./targets";

const spec = {
  label: "win-1",
  target: HOME_TARGET,
  bounds: { x: 0, y: 0, width: 1200, height: 800 },
  maximized: false,
  displayId: "browser",
  title: "Dirgha",
};

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  vi.restoreAllMocks();
});

describe("the web adapter", () => {
  it("reports that it manages one window", async () => {
    const platform = createWebWindowPlatform();
    expect(platform.capabilities()).toEqual({
      multiWindow: false,
      reason: WEB_SINGLE_WINDOW_REASON,
    });
    expect(await platform.openWindow(spec)).toEqual({
      label: "win-1",
      created: false,
      reason: WEB_SINGLE_WINDOW_REASON,
    });
    expect(await platform.focusWindow("win-1")).toBe(false);
    expect(await platform.closeWindow("win-1")).toBe(false);
  });

  it("reports the browser viewport as one display", async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 768,
    });
    const displays = await createWebWindowPlatform().listDisplays();
    expect(displays).toEqual([
      { id: "browser", workArea: { x: 0, y: 0, width: 1024, height: 768 } },
    ]);
  });

  it("asks window.confirm before discarding and keeps the window on false", async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    Object.defineProperty(window, "confirm", {
      configurable: true,
      value: confirm,
    });
    const platform = createWebWindowPlatform();
    expect(await platform.confirmDiscard("Discard?", "Unsaved changes")).toBe(
      false,
    );
    expect(await platform.confirmDiscard("Discard?", "Unsaved changes")).toBe(
      true,
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledWith("Discard?");
  });

  it("fails closed when the host has no confirmation dialog", async () => {
    Object.defineProperty(window, "confirm", {
      configurable: true,
      value: undefined,
    });
    expect(
      await createWebWindowPlatform().confirmDiscard("Discard?", "Unsaved"),
    ).toBe(false);
  });
});

describe("choosing the platform", () => {
  it("uses the web adapter outside the Tauri shell", async () => {
    expect(isTauriHost()).toBe(false);
    const platform = createWindowPlatform();
    expect(platform.capabilities().multiWindow).toBe(false);
    expect((await platform.openWindow(spec)).created).toBe(false);
  });

  it("uses the native adapter inside the Tauri shell", () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    expect(isTauriHost()).toBe(true);
    expect(createWindowPlatform().capabilities()).toEqual({
      multiWindow: true,
      reason: null,
    });
  });
});
