import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCapacitorLifecycleAdapter,
  createManualLifecycleAdapter,
  createBrowserLifecycleAdapter,
  type CapacitorAppPluginLike,
  type VisibilityDocumentLike,
} from "../lifecycle";
import {
  createCapacitorNetworkAdapter,
  createManualNetworkAdapter,
  createNavigatorNetworkAdapter,
  type CapacitorNetworkPluginLike,
  type NetworkEventTarget,
  type NavigatorLike,
} from "../network";
import {
  SseClient,
  type SseConnectRequest,
  type SseEvent,
  type SseStatus,
  type SseTransport,
  type SseTransportHandlers,
} from "../sse";

class FakeTransport implements SseTransport {
  requests: SseConnectRequest[] = [];
  handlers: SseTransportHandlers[] = [];
  closed: boolean[] = [];
  autoOpen = true;

  open(request: SseConnectRequest, handlers: SseTransportHandlers) {
    this.requests.push({ ...request });
    const index = this.handlers.length;
    this.handlers.push(handlers);
    this.closed.push(false);
    if (this.autoOpen) handlers.onOpen();
    return {
      close: () => {
        this.closed[index] = true;
      },
    };
  }

  get lastHandlers(): SseTransportHandlers | undefined {
    return this.handlers[this.handlers.length - 1];
  }

  get lastClosed(): boolean {
    return this.closed[this.closed.length - 1] ?? false;
  }

  emit(event: SseEvent) {
    this.lastHandlers?.onEvent(event);
  }

  fail(error?: unknown) {
    this.lastHandlers?.onError(error ?? new Error("connection dropped"));
  }
}

function fakeNetworkTarget(initialOnline: boolean) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const navigator: NavigatorLike = { onLine: initialOnline };
  const target: NetworkEventTarget & { navigator: NavigatorLike } = {
    navigator,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  const dispatch = (type: string) => {
    for (const listener of listeners.get(type) ?? []) listener({ type });
  };
  return { target, navigator, dispatch, listeners };
}

function fakeVisibilityDocument(initialHidden: boolean) {
  const listeners = new Set<() => void>();
  const doc: VisibilityDocumentLike = {
    visibilityState: initialHidden ? "hidden" : "visible",
    hidden: initialHidden,
    addEventListener(type, listener) {
      if (type === "visibilitychange") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "visibilitychange") listeners.delete(listener);
    },
  };
  return {
    doc,
    setHidden(hidden: boolean) {
      doc.hidden = hidden;
      doc.visibilityState = hidden ? "hidden" : "visible";
      for (const listener of [...listeners]) listener();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("network state adapter", () => {
  it("uses navigator.onLine and online/offline events as the fallback", () => {
    const { target, dispatch } = fakeNetworkTarget(true);
    const adapter = createNavigatorNetworkAdapter(target);
    const seen: boolean[] = [];
    const unsubscribe = adapter.subscribe((status) => seen.push(status.online));

    expect(adapter.getStatus()).toEqual({ online: true, connectionType: "unknown" });
    dispatch("offline");
    expect(adapter.getStatus().online).toBe(false);
    expect(adapter.getStatus().connectionType).toBe("none");
    dispatch("online");
    expect(adapter.getStatus().online).toBe(true);
    expect(seen).toEqual([true, false, true]);

    unsubscribe();
    dispatch("offline");
    expect(seen).toEqual([true, false, true]);
  });

  it("falls back to the global navigator when no target is injected", () => {
    const original = Object.getOwnPropertyDescriptor(window.navigator, "onLine");
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: false,
    });
    try {
      const adapter = createNavigatorNetworkAdapter();
      expect(adapter.getStatus().online).toBe(false);
      const seen: boolean[] = [];
      const unsubscribe = adapter.subscribe((status) => seen.push(status.online));
      window.dispatchEvent(new Event("online"));
      expect(adapter.getStatus().online).toBe(true);
      expect(seen).toEqual([false, true]);
      unsubscribe();
    } finally {
      if (original) Object.defineProperty(window.navigator, "onLine", original);
      else delete (window.navigator as unknown as { onLine?: boolean }).onLine;
    }
  });

  it("adapts a native plugin-shaped network object", async () => {
    const statusListeners: Array<
      (status: { connected: boolean; connectionType?: string }) => void
    > = [];
    let removed = false;
    const plugin: CapacitorNetworkPluginLike = {
      getStatus: async () => ({ connected: true, connectionType: "wifi" }),
      addListener: (_event, listener) => {
        statusListeners.push(listener);
        return {
          remove: () => {
            removed = true;
          },
        };
      },
    };
    const adapter = createCapacitorNetworkAdapter(plugin, {
      online: true,
      connectionType: "unknown",
    });
    const seen: Array<{ online: boolean; connectionType?: string }> = [];
    const unsubscribe = adapter.subscribe((status) => seen.push(status));
    await vi.waitFor(() => {
      expect(adapter.getStatus().connectionType).toBe("wifi");
    });
    statusListeners[0]?.({ connected: false, connectionType: "none" });
    expect(adapter.getStatus()).toEqual({ online: false, connectionType: "none" });
    expect(seen.some((status) => status.online === false)).toBe(true);
    unsubscribe();
    expect(removed).toBe(true);
  });

  it("supports deterministic manual toggles", () => {
    const network = createManualNetworkAdapter({ online: true });
    const seen: boolean[] = [];
    network.subscribe((status) => seen.push(status.online));
    network.setStatus({ online: false });
    network.setStatus({ online: true });
    expect(seen).toEqual([true, false, true]);
  });
});

describe("lifecycle adapter", () => {
  it("derives active/background from document visibility", () => {
    const { doc, setHidden } = fakeVisibilityDocument(false);
    const adapter = createBrowserLifecycleAdapter(doc);
    const seen: string[] = [];
    const unsubscribe = adapter.subscribe((state) => seen.push(state));
    expect(adapter.getState()).toBe("active");
    setHidden(true);
    expect(adapter.getState()).toBe("background");
    setHidden(false);
    expect(adapter.getState()).toBe("active");
    expect(seen).toEqual(["active", "background", "active"]);
    unsubscribe();
  });

  it("adapts a native plugin-shaped app-state listener", () => {
    const stateListeners: Array<(state: { isActive: boolean }) => void> = [];
    let removed = false;
    const plugin: CapacitorAppPluginLike = {
      addListener: (_event, listener) => {
        stateListeners.push(listener);
        return {
          remove: () => {
            removed = true;
          },
        };
      },
    };
    const adapter = createCapacitorLifecycleAdapter(plugin);
    const seen: string[] = [];
    const unsubscribe = adapter.subscribe((state) => seen.push(state));
    stateListeners[0]?.({ isActive: false });
    stateListeners[0]?.({ isActive: true });
    expect(seen).toEqual(["active", "background", "active"]);
    unsubscribe();
    expect(removed).toBe(true);
  });
});

describe("network toggle integration", () => {
  it("pauses offline, keeps the cursor, and reconnects immediately when online", () => {
    vi.useFakeTimers();
    const network = createManualNetworkAdapter({ online: true });
    const lifecycle = createManualLifecycleAdapter("active");
    const transport = new FakeTransport();
    const statuses: SseStatus[] = [];
    const events: SseEvent[] = [];
    const client = new SseClient({
      url: "/events",
      transport,
      network,
      lifecycle,
      onEvent: (event) => events.push(event),
      onStatus: (status) => statuses.push(status),
    });

    client.start();
    expect(transport.requests).toHaveLength(1);
    expect(client.getStatus()).toBe("open");
    transport.emit({ id: "evt-1", data: '{"status":"running"}' });

    network.setStatus({ online: false });
    expect(client.getStatus()).toBe("paused");
    expect(client.getStatusDetail()).toEqual({ reason: "offline" });
    expect(client.isPaused()).toBe(true);
    expect(transport.lastClosed).toBe(true);

    vi.advanceTimersByTime(10_000);
    expect(transport.requests).toHaveLength(1);
    expect(statuses).toContain("paused");

    const resumedAt = Date.now();
    network.setStatus({ online: true });
    expect(Date.now() - resumedAt).toBeLessThan(2000);
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[1].lastEventId).toBe("evt-1");
    expect(client.getStatus()).toBe("open");
    expect(events).toHaveLength(1);
  });

  it("pauses in the background and resumes on foreground with no duplicate events", () => {
    vi.useFakeTimers();
    const network = createManualNetworkAdapter({ online: true });
    const lifecycle = createManualLifecycleAdapter("active");
    const transport = new FakeTransport();
    const events: SseEvent[] = [];
    const client = new SseClient({
      url: "/events",
      transport,
      network,
      lifecycle,
      onEvent: (event) => events.push(event),
    });

    client.start();
    transport.emit({ id: "1", data: "one" });
    transport.emit({ id: "2", data: "two" });

    lifecycle.setState("background");
    expect(client.getStatus()).toBe("paused");
    expect(client.getStatusDetail()).toEqual({ reason: "background" });
    expect(transport.lastClosed).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(transport.requests).toHaveLength(1);

    lifecycle.setState("active");
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[1].lastEventId).toBe("2");
    expect(client.getStatus()).toBe("open");

    // Server replays the last two events after resume: neither is re-emitted.
    transport.emit({ id: "1", data: "one" });
    transport.emit({ id: "2", data: "two" });
    transport.emit({ id: "3", data: "three" });
    expect(events.map((event) => event.id)).toEqual(["1", "2", "3"]);
    expect(client.getStats().duplicatesDropped).toBe(2);
  });

  it("composes offline and background pause reasons without reconnecting early", () => {
    const network = createManualNetworkAdapter({ online: true });
    const lifecycle = createManualLifecycleAdapter("active");
    const transport = new FakeTransport();
    const client = new SseClient({
      url: "/events",
      transport,
      network,
      lifecycle,
    });

    client.start();
    network.setStatus({ online: false });
    lifecycle.setState("background");
    expect(client.getPauseReasons().sort()).toEqual(["background", "offline"]);

    lifecycle.setState("active");
    expect(client.getStatus()).toBe("paused");
    expect(client.getStatusDetail()).toEqual({ reason: "offline" });
    expect(transport.requests).toHaveLength(1);

    network.setStatus({ online: true });
    expect(client.getStatus()).toBe("open");
    expect(transport.requests).toHaveLength(2);
  });

  it("supports manual pause/resume and stop", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = new SseClient({ url: "/events", transport });
    client.start();
    expect(transport.requests).toHaveLength(1);

    client.pause("manual");
    expect(client.getStatus()).toBe("paused");
    expect(client.getStatusDetail()).toEqual({ reason: "manual" });
    vi.advanceTimersByTime(5000);
    expect(transport.requests).toHaveLength(1);

    client.resume("manual");
    expect(transport.requests).toHaveLength(2);
    expect(client.getStatus()).toBe("open");

    transport.fail();
    expect(client.getStatus()).toBe("reconnecting");
    client.stop();
    expect(client.getStatus()).toBe("closed");
    vi.advanceTimersByTime(10_000);
    expect(transport.requests).toHaveLength(2);
  });
});
