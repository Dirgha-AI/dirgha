import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createBrowserNotifier,
  createDesktopNotifier,
  createMemoryNotifier,
  resolveOsNotifier,
  type BrowserNotificationConstructor,
  type DesktopNotificationBridge,
} from "./osNotifier";
import type { NotificationTarget, OsNotificationRequest } from "./types";

const TARGET: NotificationTarget = {
  threadId: "thread-a",
  approvalId: "apr-1",
  itemId: "item-1",
};

const REQUEST: OsNotificationRequest = {
  id: "approval:apr-1",
  category: "approval",
  title: "Approval needed: bash",
  body: "Deploy check is waiting.",
  target: TARGET,
};

interface FakeInstance {
  title: string;
  options?: { body?: string; tag?: string; silent?: boolean };
  onclick: ((event: unknown) => void) | null;
  close(): void;
}

function fakeBrowserNotification(permission = "granted") {
  const instances: FakeInstance[] = [];
  class Fake {
    static permission = permission;
    static requestPermission = vi.fn(async () => Fake.permission);
    onclick: ((event: unknown) => void) | null = null;
    constructor(
      public title: string,
      public options?: { body?: string; tag?: string; silent?: boolean },
    ) {
      instances.push(this);
    }
    close() {}
  }
  return { Fake, instances };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browser notifier adapter", () => {
  it("is unsupported where the host has no Notification API", async () => {
    vi.stubGlobal("Notification", undefined);
    const notifier = createBrowserNotifier();
    expect(notifier.permission()).toBe("unsupported");
    expect(await notifier.show(REQUEST)).toBe("unsupported");
  });

  it("delivers and routes a click back to the request's target", async () => {
    const { Fake, instances } = fakeBrowserNotification();
    const notifier = createBrowserNotifier(Fake as unknown as BrowserNotificationConstructor);
    const onClick = vi.fn();
    notifier.onClick(onClick);
    expect(await notifier.show(REQUEST)).toBe("shown");
    expect(instances[0]?.title).toBe(REQUEST.title);
    expect(instances[0]?.options?.tag).toBe(REQUEST.id);
    instances[0]?.onclick?.({});
    expect(onClick).toHaveBeenCalledWith(TARGET);
  });

  it("reports a denied permission instead of prompting from a background event", async () => {
    const { Fake, instances } = fakeBrowserNotification("denied");
    const notifier = createBrowserNotifier(Fake as unknown as BrowserNotificationConstructor);
    expect(await notifier.show(REQUEST)).toBe("denied");
    expect(instances).toHaveLength(0);
  });

  it("never prompts implicitly when permission is still default", async () => {
    const { Fake } = fakeBrowserNotification("default");
    const notifier = createBrowserNotifier(Fake as unknown as BrowserNotificationConstructor);
    expect(await notifier.show(REQUEST)).toBe("denied");
    expect(
      await notifier.requestPermission?.(),
    ).toBe("default");
    expect(Fake.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("turns a constructor failure into 'failed', not a crash", async () => {
    class Exploding {
      static permission = "granted";
      constructor() {
        throw new Error("no notifications in this webview");
      }
    }
    const notifier = createBrowserNotifier(
      Exploding as unknown as BrowserNotificationConstructor,
    );
    expect(await notifier.show(REQUEST)).toBe("failed");
  });
});

describe("desktop bridge adapter", () => {
  function bridge(overrides: Partial<DesktopNotificationBridge> = {}): DesktopNotificationBridge {
    return {
      permission: () => "granted",
      show: vi.fn(async () => "shown" as const),
      onClick: vi.fn(() => () => undefined),
      ...overrides,
    };
  }

  it("is unsupported without a bridge", async () => {
    const notifier = createDesktopNotifier(null);
    expect(await notifier.permission()).toBe("unsupported");
    expect(await notifier.show(REQUEST)).toBe("unsupported");
    expect(() => notifier.onClick(() => undefined)()).not.toThrow();
  });

  it("forwards show and click through the injected bridge", async () => {
    const listeners = new Set<(target: NotificationTarget) => void>();
    const show = vi.fn(async () => "shown" as const);
    const notifier = createDesktopNotifier(
      bridge({
        show,
        onClick: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
    );
    const onClick = vi.fn();
    const stop = notifier.onClick(onClick);
    expect(await notifier.show(REQUEST)).toBe("shown");
    expect(show).toHaveBeenCalledWith(REQUEST);
    for (const listener of listeners) listener(TARGET);
    expect(onClick).toHaveBeenCalledWith(TARGET);
    stop();
    expect(listeners.size).toBe(0);
  });

  it("normalizes bridge failures into honest outcomes", async () => {
    const notifier = createDesktopNotifier(
      bridge({
        permission: () => {
          throw new Error("no bridge");
        },
        show: async () => {
          throw new Error("no bridge");
        },
      }),
    );
    expect(await notifier.permission()).toBe("unsupported");
    expect(await notifier.show(REQUEST)).toBe("failed");
  });
});

describe("notifier resolution", () => {
  it("prefers a bridge the desktop shell injected", async () => {
    const show = vi.fn(async () => "shown" as const);
    const notifier = resolveOsNotifier({
      __DIRGHA_DESKTOP__: {
        notifications: {
          permission: () => "granted",
          show,
          onClick: () => () => undefined,
        },
      },
    });
    expect(await notifier.show(REQUEST)).toBe("shown");
    expect(show).toHaveBeenCalled();
  });

  it("falls back to the web adapter on a plain browser host", async () => {
    vi.stubGlobal("Notification", undefined);
    expect(resolveOsNotifier({}).permission()).toBe("unsupported");
  });
});

describe("memory notifier", () => {
  it("records deliveries and activates listeners", async () => {
    const notifier = createMemoryNotifier();
    const seen = vi.fn();
    notifier.onClick(seen);
    expect(await notifier.show(REQUEST)).toBe("shown");
    expect(notifier.sent).toEqual([REQUEST]);
    notifier.activate(TARGET);
    expect(seen).toHaveBeenCalledWith(TARGET);
    notifier.setPermission("denied");
    expect(await notifier.show(REQUEST)).toBe("denied");
    expect(notifier.sent).toHaveLength(1);
  });
});
