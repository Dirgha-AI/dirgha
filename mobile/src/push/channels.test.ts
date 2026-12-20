import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ANDROID_CHANNELS,
  channelForKind,
  notificationChannelFor,
  setupAndroidChannels,
  type NotificationChannelSpec,
} from "./channels.ts";

test("defines approvals, runs and alerts channels with distinct importance and lock-screen visibility", () => {
  assert.deepEqual(
    ANDROID_CHANNELS.map((channel) => channel.id),
    ["approvals", "runs", "alerts"],
  );
  const approvals = notificationChannelFor("approval");
  assert.equal(approvals.importance, 5);
  assert.equal(approvals.visibility, "secret");
  assert.equal(approvals.vibration, true);

  const runs = notificationChannelFor("run");
  assert.equal(runs.importance, 3);
  assert.equal(runs.visibility, "private");

  const alerts = notificationChannelFor("alert");
  assert.equal(alerts.importance, 4);
  assert.equal(alerts.visibility, "private");

  assert.equal(channelForKind("approval"), "approvals");
  assert.equal(channelForKind("run"), "runs");
  assert.equal(channelForKind("alert"), "alerts");
});

test("setupAndroidChannels creates all channels on Android and is a no-op on iOS", async () => {
  const created: NotificationChannelSpec[] = [];
  const adapter = {
    async createChannel(channel: NotificationChannelSpec) {
      created.push(channel);
    },
  };
  const ids = await setupAndroidChannels(adapter, "android");
  assert.deepEqual(ids, ["approvals", "runs", "alerts"]);
  assert.equal(created.length, 3);
  assert.equal(created[0]?.id, "approvals");
  assert.equal(created[0]?.importance, 5);
  assert.equal(created[0]?.visibility, "secret");

  created.length = 0;
  const iosIds = await setupAndroidChannels(adapter, "ios");
  assert.deepEqual(iosIds, []);
  assert.equal(created.length, 0);
});
