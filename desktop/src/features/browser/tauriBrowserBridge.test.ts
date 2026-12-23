import { describe, expect, it, vi } from "vitest";

import type { BrowserAction } from "./browserBridge";
import {
  BrowserBridgeError,
  createTauriBrowserBridge,
  hasTauriHost,
  type BrowserInvoke,
} from "./tauriBrowserBridge";

type InvokeImpl = (command: string, args?: Record<string, unknown>) => unknown;

function mockInvoke(impl: InvokeImpl = () => undefined) {
  const fn = vi.fn(impl);
  return { fn, invoke: fn as unknown as BrowserInvoke };
}

function action(overrides: Partial<BrowserAction> = {}): BrowserAction {
  return {
    id: "a1",
    kind: "click",
    label: "click #submit",
    target: "#submit",
    ...overrides,
  };
}

describe("tauriBrowserBridge", () => {
  it("detects the Tauri host marker", () => {
    const target = globalThis as Record<string, unknown>;
    expect(hasTauriHost()).toBe(false);
    target.__TAURI_INTERNALS__ = {};
    try {
      expect(hasTauriHost()).toBe(true);
    } finally {
      delete target.__TAURI_INTERNALS__;
    }
  });

  it("refuses a non-loopback URL before invoking the shell", async () => {
    const { fn, invoke } = mockInvoke();
    const bridge = createTauriBrowserBridge({ invoke, pollMs: 0 });
    await expect(bridge.load("https://example.com/")).rejects.toMatchObject({
      name: "BrowserBridgeError",
      code: "BROWSER_ORIGIN_BLOCKED",
    });
    await expect(bridge.load("")).rejects.toMatchObject({
      code: "BROWSER_URL_EMPTY",
    });
    await expect(bridge.load("file:///etc/passwd")).rejects.toMatchObject({
      code: "BROWSER_URL_SCHEME_UNSUPPORTED",
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it("allows an allowlisted origin and passes the normalized URL to load", async () => {
    const { fn, invoke } = mockInvoke(() => ({
      url: "https://staging.example.test/page",
      title: "Staging",
    }));
    const bounds = { x: 10, y: 20, width: 640, height: 480 };
    const bridge = createTauriBrowserBridge({
      invoke,
      allowlist: ["https://staging.example.test"],
      bounds: () => bounds,
      pollMs: 0,
    });
    const info = await bridge.load("https://staging.example.test/page");
    expect(info).toEqual({
      url: "https://staging.example.test/page",
      title: "Staging",
    });
    expect(fn).toHaveBeenCalledWith("browser_bridge_load", {
      url: "https://staging.example.test/page",
      allowlist: ["https://staging.example.test"],
      bounds,
    });
  });

  it("normalizes bare localhost to http and routes navigate steps through load", async () => {
    const { fn, invoke } = mockInvoke(() => ({
      url: "http://localhost:5173/",
      title: "",
    }));
    const bridge = createTauriBrowserBridge({ invoke, pollMs: 0 });
    await bridge.runStep(
      action({ kind: "navigate", label: "open", target: "localhost:5173" }),
    );
    expect(fn).toHaveBeenCalledWith("browser_bridge_load", {
      url: "http://localhost:5173/",
      allowlist: [],
      bounds: null,
    });
  });

  it("sends non-navigate actions to browser_bridge_run_action", async () => {
    const { fn, invoke } = mockInvoke();
    const bridge = createTauriBrowserBridge({ invoke, pollMs: 0 });
    await bridge.runStep(action());
    expect(fn).toHaveBeenCalledWith("browser_bridge_run_action", {
      action: { kind: "click", target: "#submit" },
    });
  });

  it("maps native { code, message } refusals to BrowserBridgeError", async () => {
    const { invoke } = mockInvoke(() => {
      throw { code: "BROWSER_BRIDGE_NO_SESSION", message: "No session" };
    });
    const bridge = createTauriBrowserBridge({ invoke, pollMs: 0 });
    const failure = await bridge.screenshot().catch((cause) => cause);
    expect(failure).toBeInstanceOf(BrowserBridgeError);
    expect(failure.code).toBe("BROWSER_BRIDGE_NO_SESSION");
    expect(failure.message).toBe("No session");
  });

  it("converts screenshot bytes and reports the PNG media type", async () => {
    const { invoke } = mockInvoke(() => ({
      filename: "browser-screenshot-20260101T000000000Z-001.png",
      mediaType: "image/png",
      data: [137, 80, 78, 71],
      width: 320,
      height: 240,
    }));
    const bridge = createTauriBrowserBridge({ invoke, pollMs: 0 });
    const shot = await bridge.screenshot();
    expect(shot.mediaType).toBe("image/png");
    expect(Array.from(shot.data)).toEqual([137, 80, 78, 71]);
    expect(shot.data).toBeInstanceOf(Uint8Array);
    expect(shot.width).toBe(320);
    expect(shot.height).toBe(240);
  });

  it("streams new console entries once and keeps history", async () => {
    let batch: Array<{
      id: number;
      level: string;
      text: string;
      source: string | null;
      timestamp: string;
    }> = [
      { id: 1, level: "info", text: "ready", source: null, timestamp: "t1" },
    ];
    const { fn, invoke } = mockInvoke((command) => {
      if (command === "browser_bridge_console_entries") return batch;
      return undefined;
    });
    const bridge = createTauriBrowserBridge({ invoke, pollMs: 0 });
    const seen: string[] = [];
    const unsubscribe = bridge.onConsole((entry) => seen.push(entry.text));
    await bridge.refreshConsole();
    await bridge.refreshConsole();
    batch = [
      ...batch,
      { id: 2, level: "error", text: "boom", source: "x", timestamp: "t2" },
    ];
    await bridge.refreshConsole();
    expect(seen).toEqual(["ready", "boom"]);
    expect(bridge.consoleEntries().map((entry) => entry.id)).toEqual([1, 2]);
    expect(bridge.consoleEntries()[1].level).toBe("error");
    expect(fn).toHaveBeenCalledWith("browser_bridge_console_entries");
    unsubscribe();
  });

  it("routes agent control and stop to their commands", async () => {
    const { fn, invoke } = mockInvoke();
    const bridge = createTauriBrowserBridge({ invoke, pollMs: 0 });
    bridge.setAgentControl?.(true);
    expect(fn).toHaveBeenCalledWith("browser_bridge_set_agent_control", {
      active: true,
    });
    await bridge.stop?.();
    expect(fn).toHaveBeenCalledWith("browser_bridge_stop");
    expect(bridge.consoleEntries()).toEqual([]);
  });
});
