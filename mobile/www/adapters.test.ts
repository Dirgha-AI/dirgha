// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  APP_URL_OPEN_EVENT,
  createBrowserConnectivity,
  createBrowserDeepLinkAdapter,
  createCapacitorDeepLinkAdapter,
  detectDeepLinkAppAdapter,
  probeShareCapability,
  type BrowserWindowLike,
  type CapacitorAppPluginLike,
  type PluginListenerHandleLike,
} from "./adapters";
import type { OutboundConnectivity } from "./offline-queue";

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

describe("deep-link adapters", () => {
  it("uses a Capacitor App plugin for launch URL and appUrlOpen events", async () => {
    let handler: ((event: { url?: string }) => void) | undefined;
    const remove = vi.fn();
    const plugin: CapacitorAppPluginLike = {
      getLaunchUrl: vi.fn(async () => ({ url: "dirgha://session/cold" })),
      addListener: vi.fn((_event, listener) => {
        handler = listener;
        return Promise.resolve({ remove } satisfies PluginListenerHandleLike);
      }),
    };
    const adapter = createCapacitorDeepLinkAdapter(plugin);
    expect(await adapter.getLaunchUrl()).toBe("dirgha://session/cold");

    const seen: string[] = [];
    const unsubscribe = adapter.subscribe((url) => seen.push(url));
    await flushMicrotasks();
    handler?.({ url: "dirgha://session/warm" });
    handler?.({ url: "" });
    expect(seen).toEqual(["dirgha://session/warm"]);

    unsubscribe();
    unsubscribe();
    handler?.({ url: "dirgha://session/after-unsubscribe" });
    expect(seen).toEqual(["dirgha://session/warm"]);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("fails closed when a Capacitor plugin throws", async () => {
    const plugin: CapacitorAppPluginLike = {
      getLaunchUrl: vi.fn(async () => {
        throw new Error("bridge unavailable");
      }),
      addListener: vi.fn(() => {
        throw new Error("bridge unavailable");
      }),
    };
    const adapter = createCapacitorDeepLinkAdapter(plugin);
    expect(await adapter.getLaunchUrl()).toBeNull();
    const unsubscribe = adapter.subscribe(() => {});
    expect(() => unsubscribe()).not.toThrow();
  });

  it("prefers a detected fake Capacitor App plugin and removes its listener", async () => {
    let handler: ((event: { url?: string }) => void) | undefined;
    const remove = vi.fn();
    const plugin: CapacitorAppPluginLike = {
      getLaunchUrl: vi.fn(async () => ({ url: "dirgha://session/cold" })),
      addListener: vi.fn((_event, listener) => {
        handler = listener;
        return { remove };
      }),
    };
    const win = Object.assign(new EventTarget(), {
      location: { href: "https://dirgha.ai/app" },
      Capacitor: { Plugins: { App: plugin } },
    }) as unknown as BrowserWindowLike;
    const adapter = detectDeepLinkAppAdapter(win);
    expect(await adapter.getLaunchUrl()).toBe("dirgha://session/cold");

    const seen: string[] = [];
    const unsubscribe = adapter.subscribe((url) => seen.push(url));
    expect(plugin.addListener).toHaveBeenCalledWith("appUrlOpen", expect.any(Function));
    handler?.({ url: "dirgha://session/warm" });
    unsubscribe();
    expect(remove).toHaveBeenCalledTimes(1);
    handler?.({ url: "dirgha://session/ignored" });
    expect(seen).toEqual(["dirgha://session/warm"]);
  });

  it("falls back to browser events when the bridge plugin is unusable", async () => {
    const browserWin = Object.assign(new EventTarget(), {
      location: { href: "dirgha://session/browser" },
      Capacitor: { Plugins: { App: {} } },
    }) as unknown as BrowserWindowLike & EventTarget;
    const adapter = detectDeepLinkAppAdapter(browserWin);
    expect(await adapter.getLaunchUrl()).toBe("dirgha://session/browser");
    const seen: string[] = [];
    const unsubscribe = adapter.subscribe((url) => seen.push(url));
    browserWin.dispatchEvent(new CustomEvent(APP_URL_OPEN_EVENT, { detail: "dirgha://session/two" }));
    unsubscribe();
    expect(seen).toEqual(["dirgha://session/two"]);

    const throwingWin = {
      location: { href: "https://dirgha.ai/app" },
      get Capacitor(): { Plugins: { App?: unknown } } {
        throw new Error("bridge unavailable");
      },
    } as unknown as BrowserWindowLike;
    expect(await detectDeepLinkAppAdapter(throwingWin).getLaunchUrl()).toBeNull();
  });

  it("reads a browser launch URL and resumes from the custom event", async () => {
    const win = Object.assign(new EventTarget(), {
      location: { href: "dirgha://file/docs/a.md?workspace=ws" },
    }) as unknown as BrowserWindowLike & EventTarget;
    const adapter = createBrowserDeepLinkAdapter(win);
    expect(await adapter.getLaunchUrl()).toBe("dirgha://file/docs/a.md?workspace=ws");

    const seen: string[] = [];
    const unsubscribe = adapter.subscribe((url) => seen.push(url));
    win.dispatchEvent(new CustomEvent(APP_URL_OPEN_EVENT, { detail: "dirgha://session/one" }));
    win.dispatchEvent(
      new CustomEvent(APP_URL_OPEN_EVENT, { detail: { url: "dirgha://session/two" } }),
    );
    win.dispatchEvent(new CustomEvent(APP_URL_OPEN_EVENT, { detail: { url: 42 } }));
    expect(seen).toEqual(["dirgha://session/one", "dirgha://session/two"]);

    unsubscribe();
    win.dispatchEvent(new CustomEvent(APP_URL_OPEN_EVENT, { detail: "dirgha://session/three" }));
    expect(seen).toEqual(["dirgha://session/one", "dirgha://session/two"]);
  });

  it("returns no browser launch URL for an ordinary http page", async () => {
    const win = Object.assign(new EventTarget(), {
      location: { href: "https://dirgha.ai/app" },
    }) as unknown as BrowserWindowLike;
    expect(await createBrowserDeepLinkAdapter(win).getLaunchUrl()).toBeNull();
  });

  it("detects the Capacitor bridge first and falls back to browser events", async () => {
    const plugin: CapacitorAppPluginLike = {
      getLaunchUrl: async () => ({ url: "dirgha://session/native" }),
    };
    const nativeWin = Object.assign(new EventTarget(), {
      location: { href: "https://dirgha.ai/app" },
      Capacitor: { Plugins: { App: plugin } },
    }) as unknown as BrowserWindowLike;
    expect(await detectDeepLinkAppAdapter(nativeWin).getLaunchUrl()).toBe(
      "dirgha://session/native",
    );

    const browserWin = Object.assign(new EventTarget(), {
      location: { href: "dirgha://session/browser" },
    }) as unknown as BrowserWindowLike;
    expect(await detectDeepLinkAppAdapter(browserWin).getLaunchUrl()).toBe(
      "dirgha://session/browser",
    );
  });
});

describe("browser connectivity adapter", () => {
  it("reads navigator.onLine and follows online/offline events", () => {
    const win = new EventTarget() as unknown as BrowserWindowLike & EventTarget;
    const nav = { onLine: false };
    const connectivity: OutboundConnectivity = createBrowserConnectivity(win, nav);
    expect(connectivity.isOnline()).toBe(false);

    const seen: boolean[] = [];
    const unsubscribe = connectivity.subscribe?.((online) => seen.push(online)) ?? (() => {});
    win.dispatchEvent(new Event("online"));
    win.dispatchEvent(new Event("offline"));
    expect(seen).toEqual([true, false]);

    unsubscribe();
    win.dispatchEvent(new Event("online"));
    expect(seen).toEqual([true, false]);
  });
});

describe("share capability probe", () => {
  it("prefers Web Share, then clipboard, and is honest when neither exists", () => {
    expect(
      probeShareCapability({ share: async () => {} }, { writeText: async () => {} }),
    ).toEqual({ available: true, method: "web-share" });
    expect(probeShareCapability({}, { writeText: async () => {} })).toEqual({
      available: true,
      method: "clipboard",
    });
    expect(probeShareCapability({ clipboard: { writeText: async () => {} } }, null)).toEqual({
      available: true,
      method: "clipboard",
    });
    const unavailable = probeShareCapability({}, null);
    expect(unavailable.available).toBe(false);
    expect(unavailable.method).toBeNull();
    expect(unavailable.reason).toMatch(/not available/i);
  });
});
