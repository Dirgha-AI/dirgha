import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCapacitorPushAdapter,
  createUnavailablePushAdapter,
  loadCapacitorPushAdapter,
  toCapacitorChannel,
} from "./adapter.ts";
import { notificationChannelFor } from "./channels.ts";

test("loadCapacitorPushAdapter is honest when the optional plugin is absent", async () => {
  const missing = await loadCapacitorPushAdapter({
    importer: async () => {
      throw new Error("Cannot find module");
    },
  });
  assert.equal(missing.available, false);
  assert.equal(missing.kind, "unavailable");
  assert.match(missing.unavailableReason ?? "", /not installed/i);
  assert.equal(await missing.checkPermission(), "unavailable");
  assert.equal(await missing.requestPermission(), "unavailable");
  await assert.rejects(() => missing.register(), /unavailable/i);

  const wrongExport = await loadCapacitorPushAdapter({
    importer: async () => ({ default: {} }),
  });
  assert.equal(wrongExport.available, false);
  assert.match(wrongExport.unavailableReason ?? "", /no PushNotifications export/i);

  const explicit = createUnavailablePushAdapter("custom reason");
  assert.equal(explicit.available, false);
  assert.equal(explicit.unavailableReason, "custom reason");
});

test("Capacitor adapter maps permissions, listeners, channels and events", async () => {
  const listeners = new Map<string, (payload: unknown) => void>();
  let permission = "prompt";
  let registered = 0;
  const channels: Array<Record<string, unknown>> = [];
  const plugin = {
    async checkPermissions() {
      return { receive: permission };
    },
    async requestPermissions() {
      permission = "granted";
      return { receive: "granted" };
    },
    async register() {
      registered += 1;
    },
    addListener(event: string, handler: (payload: unknown) => void) {
      listeners.set(event, handler);
      return { remove() {} };
    },
    async createChannel(channel: Record<string, unknown>) {
      channels.push(channel);
    },
  };
  const adapter = createCapacitorPushAdapter(plugin);
  assert.equal(adapter.available, true);
  assert.equal(await adapter.checkPermission(), "prompt");
  assert.equal(await adapter.requestPermission(), "granted");
  await adapter.register();
  assert.equal(registered, 1);

  const tokens: string[] = [];
  const received: Array<{ id?: string; data: Record<string, unknown> }> = [];
  const actions: Array<{ actionId: string; data: Record<string, unknown> }> = [];
  await adapter.subscribe("registration", (token) => tokens.push(token));
  await adapter.subscribe("notificationReceived", (event) => received.push(event));
  await adapter.subscribe("notificationActionPerformed", (event) =>
    actions.push({ actionId: event.actionId, data: event.notification.data }),
  );
  listeners.get("registration")?.({ value: "token_123" });
  listeners.get("pushNotificationReceived")?.({});
  listeners.get("notificationReceived")?.({ id: "n1", data: { kind: "run" } });
  listeners.get("notificationActionPerformed")?.({
    actionId: "tap",
    notification: { id: "n1", data: { kind: "run" } },
  });
  assert.deepEqual(tokens, ["token_123"]);
  assert.deepEqual(received, [{ id: "n1", data: { kind: "run" } }]);
  assert.deepEqual(actions, [{ actionId: "tap", data: { kind: "run" } }]);

  await adapter.createChannel(notificationChannelFor("approval"));
  assert.equal(channels.length, 1);
  assert.deepEqual(channels[0], {
    id: "approvals",
    name: "Approvals",
    description: "Approval requests waiting for a decision",
    importance: 5,
    visibility: -1,
    vibration: true,
  });
  assert.equal(toCapacitorChannel(notificationChannelFor("run")).visibility, 0);
});
