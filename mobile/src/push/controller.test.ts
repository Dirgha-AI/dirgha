import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  PushAdapter,
  PushAdapterEventMap,
} from "./adapter.ts";
import type { NotificationChannelSpec } from "./channels.ts";
import { createPushController } from "./controller.ts";
import { createPushDelivery } from "./delivery.ts";
import { createMemoryPushInbox } from "./inbox.ts";
import {
  createDeviceTokenRegistry,
  type DeviceRefreshInput,
  type DeviceRegistrationInput,
  type PushRegistryTransport,
} from "./registry.ts";
import type { PushLogEntry, PushPermissionState } from "./types.ts";

const TOKEN_A = "fcm_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "fcm_token_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

interface FakeAdapter extends PushAdapter {
  handlers: { [K in keyof PushAdapterEventMap]?: PushAdapterEventMap[K] };
  emit<K extends keyof PushAdapterEventMap>(event: K, ...args: Parameters<PushAdapterEventMap[K]>): void;
  createdChannels: NotificationChannelSpec[];
  registerCalls: number;
  unsubscribed: number;
}

function createFakeAdapter(initialPermission: PushPermissionState, available = true): FakeAdapter {
  let permission = initialPermission;
  const handlers: FakeAdapter["handlers"] = {};
  const adapter: FakeAdapter = {
    kind: available ? "custom" : "unavailable",
    available,
    ...(available ? {} : { unavailableReason: "plugin absent" }),
    handlers,
    createdChannels: [],
    registerCalls: 0,
    unsubscribed: 0,
    async checkPermission() {
      return available ? permission : "unavailable";
    },
    async requestPermission() {
      return available ? permission : "unavailable";
    },
    async register() {
      adapter.registerCalls += 1;
    },
    async subscribe(event, handler) {
      (handlers as Record<string, unknown>)[event] = handler;
      return () => {
        adapter.unsubscribed += 1;
        delete (handlers as Record<string, unknown>)[event];
      };
    },
    async createChannel(channel) {
      adapter.createdChannels.push(channel);
    },
    emit(event, ...args) {
      const handler = handlers[event] as ((...a: unknown[]) => void) | undefined;
      handler?.(...args);
    },
  } as FakeAdapter;
  return adapter;
}

function createFixture(adapter: FakeAdapter, platform: "android" | "ios" = "android") {
  const calls: Array<{ method: string; input: unknown }> = [];
  const transport: PushRegistryTransport = {
    async register(input: DeviceRegistrationInput) {
      calls.push({ method: "register", input });
      return { status: 201 };
    },
    async refresh(input: DeviceRefreshInput) {
      calls.push({ method: "refresh", input });
      return { status: 200 };
    },
    async deregister(input) {
      calls.push({ method: "deregister", input });
      return { status: 204 };
    },
  };
  const logs: PushLogEntry[] = [];
  const inbox = createMemoryPushInbox({ idFactory: (() => {
    let n = 0;
    return () => `inbox_${++n}`;
  })() });
  const navigated: string[] = [];
  const delivery = createPushDelivery({
    inbox,
    navigate: (link) => navigated.push(link),
    logger: (entry) => logs.push(entry),
  });
  const registry = createDeviceTokenRegistry({
    transport,
    logger: (entry) => logs.push(entry),
  });
  const controller = createPushController({
    adapter,
    registry,
    inbox,
    delivery,
    platform,
    workspaceId: "ws_1",
    deviceId: "pixel-8",
    appVersion: "2.0.4",
    logger: (entry) => logs.push(entry),
  });
  return { calls, logs, inbox, navigated, registry, controller };
}

test("denied permission falls back to the in-app inbox and never registers a push token", async () => {
  const adapter = createFakeAdapter("denied");
  const { calls, logs, inbox, controller } = createFixture(adapter);
  const result = await controller.enable();
  assert.equal(result.mode, "inbox_fallback");
  if (result.mode === "inbox_fallback") {
    assert.equal(result.permission, "denied");
    assert.equal(result.reason, "permission_denied");
  }
  assert.equal(adapter.registerCalls, 0);
  assert.equal(calls.length, 0);
  const items = inbox.list();
  assert.equal(items.length, 1);
  assert.equal(items[0]?.source, "permission_denied");
  assert.equal(items[0]?.deepLink, "/inbox");
  assert.equal(JSON.stringify(logs).includes("fcm_token"), false);
  assert.equal(controller.state().mode, "inbox_fallback");
});

test("unavailable adapter is reported honestly and falls back to the inbox", async () => {
  const adapter = createFakeAdapter("unavailable", false);
  const { calls, inbox, controller } = createFixture(adapter);
  const result = await controller.enable();
  assert.equal(result.mode, "unavailable");
  if (result.mode === "unavailable") {
    assert.equal(result.permission, "unavailable");
    assert.equal(result.reason, "plugin absent");
    assert.deepEqual(result.channels, []);
  }
  assert.equal(adapter.registerCalls, 0);
  assert.equal(calls.length, 0);
  assert.equal(inbox.list()[0]?.source, "push_unavailable");
});

test("prompt requests permission; a denial after prompt still falls back to inbox", async () => {
  const adapter = createFakeAdapter("prompt");
  const { calls, inbox, controller } = createFixture(adapter);
  const result = await controller.enable();
  assert.equal(result.mode, "inbox_fallback");
  if (result.mode === "inbox_fallback") {
    assert.equal(result.permission, "prompt");
    assert.equal(result.reason, "permission_not_granted");
  }
  assert.equal(adapter.registerCalls, 0);
  assert.equal(calls.length, 0);
  assert.equal(inbox.list().length, 1);
});

test("granted permission creates Android channels, registers, and syncs token refresh", async () => {
  const adapter = createFakeAdapter("granted");
  const { calls, logs, controller } = createFixture(adapter);
  const result = await controller.enable();
  assert.equal(result.mode, "push");
  if (result.mode === "push") {
    assert.equal(result.permission, "granted");
    assert.deepEqual(result.channels, ["approvals", "runs", "alerts"]);
    assert.equal(result.subscribed, 4);
  }
  assert.equal(adapter.createdChannels.length, 3);
  assert.equal(adapter.registerCalls, 1);
  assert.equal(controller.state().enabled, true);

  adapter.emit("registration", TOKEN_A);
  await controller.whenIdle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "register");
  assert.equal(controller.state().mode, "push");

  // Token refresh: same token is a no-op, a new token rotates on the server.
  adapter.emit("registration", TOKEN_A);
  await controller.whenIdle();
  assert.equal(calls.length, 1);

  adapter.emit("registration", TOKEN_B);
  await controller.whenIdle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.method, "refresh");
  assert.deepEqual(calls[1]?.input, {
    workspaceId: "ws_1",
    deviceId: "pixel-8",
    token: TOKEN_B,
  });

  const logText = JSON.stringify(logs);
  assert.equal(logText.includes(TOKEN_A), false);
  assert.equal(logText.includes(TOKEN_B), false);
  assert.ok(logs.some((entry) => entry.event === "push_token_refreshed"));
});

test("iOS skips Android channel creation but still registers", async () => {
  const adapter = createFakeAdapter("granted");
  const { controller } = createFixture(adapter, "ios");
  const result = await controller.enable();
  assert.equal(result.mode, "push");
  if (result.mode === "push") assert.deepEqual(result.channels, []);
  assert.equal(adapter.createdChannels.length, 0);
  assert.equal(adapter.registerCalls, 1);
});

test("foreground and background/killed listeners route through the controller", async () => {
  const adapter = createFakeAdapter("granted");
  let coldStart = false;
  const calls: Array<{ method: string; input: unknown }> = [];
  const inbox = createMemoryPushInbox();
  const navigated: string[] = [];
  const delivery = createPushDelivery({ inbox, navigate: (link) => navigated.push(link) });
  const registry = createDeviceTokenRegistry({
    transport: {
      async register(input) {
        calls.push({ method: "register", input });
        return { status: 201 };
      },
      async refresh(input) {
        calls.push({ method: "refresh", input });
        return { status: 200 };
      },
      async deregister() {
        return { status: 204 };
      },
    },
  });
  const controller = createPushController({
    adapter,
    registry,
    inbox,
    delivery,
    platform: "android",
    workspaceId: "ws_1",
    deviceId: "pixel-8",
    consumeColdStart: () => coldStart,
  });
  await controller.enable();

  const approval = {
    version: 1,
    kind: "approval",
    channelId: "approvals",
    title: "Approval needed",
    body: "A workspace action is waiting for your decision.",
    deepLink: "/approvals/apr_1",
    approvalId: "apr_1",
  };
  adapter.emit("notificationReceived", { data: approval });
  assert.deepEqual(navigated, []);
  assert.equal(inbox.list()[0]?.deliveryState, "foreground");

  adapter.emit("notificationActionPerformed", {
    actionId: "tap",
    notification: { data: approval },
  });
  assert.deepEqual(navigated, ["/approvals/apr_1"]);
  assert.equal(inbox.list()[0]?.deliveryState, "background");

  coldStart = true;
  adapter.emit("notificationActionPerformed", {
    actionId: "tap",
    notification: { data: approval },
  });
  assert.equal(inbox.list()[0]?.deliveryState, "killed");
  assert.equal(navigated.length, 2);
});

test("disable unsubscribes listeners and deregisters the device", async () => {
  const adapter = createFakeAdapter("granted");
  const { calls, controller } = createFixture(adapter);
  await controller.enable();
  adapter.emit("registration", TOKEN_A);
  await controller.whenIdle();
  const result = await controller.disable();
  assert.equal(result.deregistered, true);
  assert.equal(adapter.unsubscribed, 4);
  assert.equal(calls.at(-1)?.method, "deregister");
  assert.deepEqual(calls.at(-1)?.input, { workspaceId: "ws_1", deviceId: "pixel-8" });
  assert.equal(controller.state().enabled, false);
});
