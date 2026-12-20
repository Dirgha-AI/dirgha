import { describe, expect, it, vi } from "vitest";

import type { OsNotificationRequest } from "../types";
import {
  createOsNotificationAdapter,
  isOsNativeHost,
  resolveOsNotificationAdapter,
} from "./adapter";
import {
  DEEP_LINK_VERSION,
  createDeepLinkPayload,
  encodeDeepLinkUri,
  type DeepLinkPayload,
} from "./deepLink";
import { createFakeDesktopHost } from "./fakeHost";
import type { OsClickResolution, OsNativeHost } from "./types";

const TARGET = {
  threadId: "thread-a",
  approvalId: "apr-1",
  turnId: "turn-1",
  itemId: "item-1",
};

const REQUEST: OsNotificationRequest = {
  id: "approval:apr-1",
  category: "approval",
  title: "Approval needed: bash",
  body: "Deploy check is waiting.",
  target: TARGET,
};

function adapterFor(
  options?: Parameters<typeof createFakeDesktopHost>[0],
) {
  const fake = createFakeDesktopHost(options);
  return { fake, adapter: createOsNotificationAdapter(fake.notifications) };
}

describe("adapter without a native host", () => {
  it("reports every operation as honestly unsupported, never a silent success", async () => {
    const adapter = createOsNotificationAdapter(null);
    expect(adapter.hostPresent).toBe(false);
    expect(await adapter.permission()).toBe("unsupported");
    expect(await adapter.requestPermission()).toBe("unsupported");
    expect(await adapter.availability()).toEqual({
      hostPresent: false,
      permission: "unsupported",
      canDeliver: false,
      status: "unavailable",
      messageKey: "notifications.permission.unsupported",
      canRequest: false,
      fallback: "in-app",
    });
    expect(await adapter.show(REQUEST)).toEqual({
      id: REQUEST.id,
      outcome: "unsupported",
      permission: "unsupported",
      inAppFallback: true,
      deepLink: createDeepLinkPayload(TARGET),
      reason: "no-native-host",
    });
    expect(await adapter.dismiss(REQUEST.id)).toEqual({
      id: REQUEST.id,
      status: "unsupported",
      reason: "no-native-host",
    });
    const listener = vi.fn();
    const stop = adapter.onClick(listener);
    expect(typeof stop).toBe("function");
    expect(() => stop()).not.toThrow();
    expect(listener).not.toHaveBeenCalled();
  });

  it("treats a partial or malformed bridge as absent", async () => {
    expect(isOsNativeHost(undefined)).toBe(false);
    expect(isOsNativeHost({ permission: () => "granted" })).toBe(false);
    const partial = createOsNotificationAdapter({
      permission: () => "granted",
    } as unknown as OsNativeHost);
    expect(partial.hostPresent).toBe(false);
    expect((await partial.show(REQUEST)).outcome).toBe("unsupported");

    const fromScope = resolveOsNotificationAdapter({
      __DIRGHA_DESKTOP__: { notifications: { show: () => undefined } },
    });
    expect(fromScope.hostPresent).toBe(false);
    expect((await fromScope.availability()).status).toBe("unavailable");
  });

  it("resolves a real injected host from the scope", async () => {
    const fake = createFakeDesktopHost();
    const adapter = resolveOsNotificationAdapter(fake.scope);
    expect(adapter.hostPresent).toBe(true);
    expect(await adapter.permission()).toBe("granted");
    expect((await adapter.show(REQUEST)).outcome).toBe("shown");
    expect(fake.delivered).toHaveLength(1);
  });
});

describe("permission handling", () => {
  it("reports denied without calling show and points at the in-app fallback", async () => {
    const { fake, adapter } = adapterFor({ permission: "denied" });
    const result = await adapter.show(REQUEST);
    expect(result).toMatchObject({
      id: REQUEST.id,
      outcome: "denied",
      permission: "denied",
      inAppFallback: true,
      reason: "permission-denied",
    });
    expect(result.deepLink).toEqual(createDeepLinkPayload(TARGET));
    expect(fake.showCalls).toHaveLength(0);
    expect(fake.delivered).toHaveLength(0);
    expect(await adapter.availability()).toEqual({
      hostPresent: true,
      permission: "denied",
      canDeliver: false,
      status: "denied",
      messageKey: "notifications.permission.denied",
      canRequest: false,
      fallback: "in-app",
    });
  });

  it("never prompts implicitly when permission is still default", async () => {
    const { fake, adapter } = adapterFor({ permission: "default" });
    const result = await adapter.show(REQUEST);
    expect(result).toMatchObject({
      outcome: "denied",
      permission: "default",
      inAppFallback: true,
      reason: "permission-not-granted",
    });
    expect(fake.requestCalls).toBe(0);
    expect(fake.showCalls).toHaveLength(0);
    expect(await adapter.availability()).toMatchObject({
      status: "needs-permission",
      permission: "default",
      canRequest: true,
      messageKey: "notifications.permission.default",
    });
  });

  it("asks only on a user gesture and reports the resulting state", async () => {
    const { fake, adapter } = adapterFor({
      permission: "default",
      requestResult: "granted",
    });
    expect(await adapter.permission()).toBe("default");
    expect(await adapter.requestPermission()).toBe("granted");
    expect(fake.requestCalls).toBe(1);
    expect(await adapter.availability()).toMatchObject({
      status: "available",
      canDeliver: true,
    });
    expect((await adapter.show(REQUEST)).outcome).toBe("shown");
  });

  it("keeps a user refusal denied instead of retrying", async () => {
    const { fake, adapter } = adapterFor({
      permission: "default",
      requestResult: "denied",
    });
    expect(await adapter.requestPermission()).toBe("denied");
    expect(await adapter.permission()).toBe("denied");
    expect(fake.requestCalls).toBe(1);
  });

  it("degrades to unsupported when the permission probe throws", async () => {
    const { fake, adapter } = adapterFor();
    fake.setPermissionProbeThrows(true);
    expect(await adapter.permission()).toBe("unsupported");
    expect(await adapter.requestPermission()).toBe("unsupported");
    expect(await adapter.availability()).toMatchObject({
      status: "unavailable",
      permission: "unsupported",
      messageKey: "notifications.permission.unsupported",
    });
    const result = await adapter.show(REQUEST);
    expect(result).toMatchObject({
      outcome: "unsupported",
      inAppFallback: true,
      reason: "host-unsupported",
    });
    expect(fake.showCalls).toHaveLength(0);
  });

  it("does not claim it can request when the host has no request method", async () => {
    const fake = createFakeDesktopHost({ permission: "default" });
    const host: OsNativeHost = {
      permission: fake.notifications.permission,
      show: fake.notifications.show,
      dismiss: fake.notifications.dismiss,
      onClick: fake.notifications.onClick,
    };
    const adapter = createOsNotificationAdapter(host);
    expect(await adapter.availability()).toMatchObject({
      status: "needs-permission",
      canRequest: false,
    });
    expect(await adapter.requestPermission()).toBe("default");
  });
});

describe("delivery", () => {
  it("hands the native host a normalized payload and records the shown notification", async () => {
    const { fake, adapter } = adapterFor();
    const result = await adapter.show(REQUEST);
    expect(result).toEqual({
      id: REQUEST.id,
      outcome: "shown",
      permission: "granted",
      inAppFallback: false,
      deepLink: createDeepLinkPayload(TARGET),
    });
    expect(fake.showCalls).toEqual([
      {
        id: REQUEST.id,
        category: "approval",
        title: REQUEST.title,
        body: REQUEST.body,
        tag: REQUEST.id,
        silent: false,
        deepLink: createDeepLinkPayload(TARGET),
      },
    ]);
    expect(fake.delivered).toHaveLength(1);
    expect(fake.delivered[0]?.tag).toBe(REQUEST.id);
  });

  it("honours explicit tag and silent flags and a targetless request", async () => {
    const { fake, adapter } = adapterFor();
    const result = await adapter.show({
      id: "run:1",
      category: "runFinished",
      title: "Run finished",
      body: "Done.",
      tag: "runs",
      silent: true,
    });
    expect(result.outcome).toBe("shown");
    expect(result.deepLink).toBeNull();
    expect(fake.showCalls[0]).toMatchObject({ tag: "runs", silent: true, deepLink: null });
  });

  it("replaces a notification with the same id instead of stacking it", async () => {
    const { fake, adapter } = adapterFor();
    await adapter.show(REQUEST);
    const replacement: OsNotificationRequest = {
      ...REQUEST,
      body: "Updated body",
      target: { threadId: "thread-b", approvalId: "apr-2" },
    };
    await adapter.show(replacement);
    expect(fake.delivered).toHaveLength(1);
    expect(fake.delivered[0]?.body).toBe("Updated body");
  });

  it("maps host refusals and exceptions to honest outcomes with the in-app fallback", async () => {
    const { fake, adapter } = adapterFor();

    fake.failNextShow("denied", "blocked by focus mode");
    expect(await adapter.show(REQUEST)).toMatchObject({
      outcome: "denied",
      inAppFallback: true,
      reason: "blocked by focus mode",
    });

    fake.failNextShow("unsupported");
    expect(await adapter.show(REQUEST)).toMatchObject({
      outcome: "unsupported",
      inAppFallback: true,
      reason: "unsupported",
    });

    fake.failNextShow();
    expect(await adapter.show(REQUEST)).toMatchObject({
      outcome: "failed",
      inAppFallback: true,
      reason: "failed",
    });
    expect(fake.delivered).toHaveLength(0);

    const throwing = createOsNotificationAdapter({
      permission: fake.notifications.permission,
      show: async () => {
        throw new Error("native channel closed");
      },
      dismiss: fake.notifications.dismiss,
      onClick: fake.notifications.onClick,
    });
    expect(await throwing.show(REQUEST)).toMatchObject({
      outcome: "failed",
      inAppFallback: true,
      reason: "native channel closed",
    });
  });
});

describe("dismiss", () => {
  it("removes a delivered notification and reports a repeat as absent", async () => {
    const { fake, adapter } = adapterFor();
    await adapter.show(REQUEST);
    expect(await adapter.dismiss(REQUEST.id)).toEqual({
      id: REQUEST.id,
      status: "dismissed",
    });
    expect(fake.delivered).toHaveLength(0);
    expect(fake.dismissCalls).toEqual([REQUEST.id]);
    expect(await adapter.dismiss(REQUEST.id)).toEqual({
      id: REQUEST.id,
      status: "absent",
      reason: "not-found",
    });
  });

  it("maps host refusal reasons and exceptions honestly", async () => {
    const { fake, adapter } = adapterFor();
    fake.failNextDismiss("denied", "not permitted");
    expect(await adapter.dismiss("x")).toMatchObject({
      status: "denied",
      reason: "not permitted",
    });
    fake.failNextDismiss("unsupported");
    expect(await adapter.dismiss("x")).toMatchObject({
      status: "unsupported",
      reason: "unsupported",
    });
    fake.failNextDismiss("failed", "os error");
    expect(await adapter.dismiss("x")).toMatchObject({
      status: "failed",
      reason: "os error",
    });

    const throwing = createOsNotificationAdapter({
      permission: fake.notifications.permission,
      show: fake.notifications.show,
      dismiss: async () => {
        throw new Error("tray unavailable");
      },
      onClick: fake.notifications.onClick,
    });
    expect(await throwing.dismiss("x")).toEqual({
      id: "x",
      status: "failed",
      reason: "tray unavailable",
    });
  });
});

describe("click resolution", () => {
  it("delivers the recorded deep link when a shown notification is clicked", async () => {
    const { fake, adapter } = adapterFor();
    const resolutions: OsClickResolution[] = [];
    const stop = adapter.onClick((resolution) => resolutions.push(resolution));
    await adapter.show(REQUEST);
    expect(fake.clickListeners).toBe(1);

    expect(fake.click(REQUEST.id)).toBe(true);
    expect(resolutions).toEqual([
      {
        kind: "deep-link",
        id: REQUEST.id,
        link: createDeepLinkPayload(TARGET),
      },
    ]);

    stop();
    expect(fake.clickListeners).toBe(0);
    expect(fake.click(REQUEST.id)).toBe(true);
    expect(resolutions).toHaveLength(1);
  });

  it("uses the latest payload after a notification is replaced", async () => {
    const { fake, adapter } = adapterFor();
    const seen = vi.fn();
    adapter.onClick(seen);
    await adapter.show(REQUEST);
    const nextTarget = { threadId: "thread-b", approvalId: "apr-2" };
    await adapter.show({ ...REQUEST, target: nextTarget });
    fake.click(REQUEST.id);
    expect(seen).toHaveBeenCalledWith({
      kind: "deep-link",
      id: REQUEST.id,
      link: createDeepLinkPayload(nextTarget),
    });
  });

  it("reports targetless, unknown and stale clicks instead of guessing", async () => {
    const { fake, adapter } = adapterFor();
    const resolutions: OsClickResolution[] = [];
    adapter.onClick((resolution) => resolutions.push(resolution));

    await adapter.show({
      id: "run:1",
      category: "runFinished",
      title: "Run finished",
      body: "Done.",
    });
    fake.click("run:1");
    fake.forceClick("ghost");
    expect(resolutions).toEqual([
      { kind: "no-target", id: "run:1" },
      { kind: "unknown-notification", id: "ghost" },
    ]);

    await adapter.show(REQUEST);
    await adapter.dismiss(REQUEST.id);
    expect(fake.click(REQUEST.id)).toBe(false);
    fake.forceClick(REQUEST.id);
    expect(resolutions.at(-1)).toEqual({
      kind: "unknown-notification",
      id: REQUEST.id,
    });
  });

  it("prefers a valid host-supplied link and flags an invalid one", async () => {
    const { fake, adapter } = adapterFor();
    const resolutions: OsClickResolution[] = [];
    adapter.onClick((resolution) => resolutions.push(resolution));
    await adapter.show(REQUEST);

    const custom: DeepLinkPayload = {
      version: DEEP_LINK_VERSION,
      threadId: "thread-z",
      approvalId: "apr-9",
    };
    fake.click(REQUEST.id, { deepLink: encodeDeepLinkUri(custom) });
    expect(resolutions.at(-1)).toEqual({
      kind: "deep-link",
      id: REQUEST.id,
      link: custom,
    });

    fake.click(REQUEST.id, { deepLink: custom });
    expect(resolutions.at(-1)).toEqual({
      kind: "deep-link",
      id: REQUEST.id,
      link: custom,
    });

    fake.click(REQUEST.id, { deepLink: "https://example.com/thread-a" });
    expect(resolutions.at(-1)).toEqual({
      kind: "invalid-link",
      id: REQUEST.id,
      reason: "wrong-scheme",
    });

    fake.click(REQUEST.id, {
      deepLink: { version: 9, threadId: "x" } as unknown as DeepLinkPayload,
    });
    expect(resolutions.at(-1)).toEqual({
      kind: "invalid-link",
      id: REQUEST.id,
      reason: "unsupported-version",
    });
  });

  it("stays silent when no listener is registered and never throws on activation", async () => {
    const { fake, adapter } = adapterFor();
    await adapter.show(REQUEST);
    expect(() => fake.click(REQUEST.id)).not.toThrow();
    expect(fake.click("never-shown")).toBe(false);
    const stop = adapter.onClick(() => undefined);
    expect(() => fake.forceClick("")).not.toThrow();
    stop();
  });
});
