/**
 * APNs adapter: registration, permission denied, expired token, redaction.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/apns.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ApnsController,
  type ApnsBridge,
  type ApnsToken,
  type PushPermission,
} from "../src/ios/apns.ts";

const TOKEN = "a".repeat(64);
const OTHER_TOKEN = "b".repeat(64);

interface FakeBridge extends ApnsBridge {
  calls: string[];
}

function fakeBridge(options: {
  permission?: PushPermission;
  requested?: PushPermission;
  registerError?: Error;
  checkError?: Error;
} = {}): FakeBridge {
  const calls: string[] = [];
  return {
    calls,
    async checkPermission() {
      calls.push("checkPermission");
      if (options.checkError) throw options.checkError;
      return options.permission ?? "granted";
    },
    async requestPermission() {
      calls.push("requestPermission");
      return options.requested ?? "granted";
    },
    async register() {
      calls.push("register");
      if (options.registerError) throw options.registerError;
    },
    async unregister() {
      calls.push("unregister");
    },
  };
}

test("granted permission registers and a valid token completes the flow", async () => {
  const bridge = fakeBridge();
  const controller = new ApnsController({ bridge, now: () => 1_000 });
  const seen: ApnsToken[] = [];
  controller.onToken({ onToken: (token) => seen.push(token) });

  const result = await controller.register();
  assert.equal(result.state, "registering");
  assert.equal(result.fallback, null);
  assert.deepEqual(bridge.calls, ["checkPermission", "register"]);

  assert.equal(controller.acceptToken({ value: TOKEN, environment: "sandbox" }), true);
  assert.equal(controller.state, "registered");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.environment, "sandbox");
  assert.equal(controller.describe().registered, true);
  assert.equal(controller.describe().ageMs, 0);
});

test("denied permission is an honest inbox fallback and never registers", async () => {
  const bridge = fakeBridge({ permission: "denied" });
  const controller = new ApnsController({ bridge });
  const result = await controller.register();
  assert.equal(result.state, "denied");
  assert.equal(result.fallback, "inbox");
  assert.match(result.message ?? "", /inbox/i);
  assert.deepEqual(bridge.calls, ["checkPermission"]);
});

test("a prompt is requested once; denial still falls back to the inbox", async () => {
  const bridge = fakeBridge({ permission: "prompt", requested: "denied" });
  const controller = new ApnsController({ bridge });
  const result = await controller.register();
  assert.equal(result.state, "denied");
  assert.equal(result.fallback, "inbox");
  assert.deepEqual(bridge.calls, ["checkPermission", "requestPermission"]);

  const granted = fakeBridge({ permission: "prompt", requested: "granted" });
  assert.equal((await new ApnsController({ bridge: granted }).register()).state, "registering");
});

test("unavailable permission and registration errors fall back without throwing", async () => {
  const unavailable = new ApnsController({ bridge: fakeBridge({ permission: "unavailable" }) });
  const first = await unavailable.register();
  assert.equal(first.state, "unavailable");
  assert.equal(first.fallback, "inbox");

  const failing = new ApnsController({ bridge: fakeBridge({ registerError: new Error("boom") }) });
  const second = await failing.register();
  assert.equal(second.state, "unavailable");
  assert.equal(second.fallback, "inbox");

  const broken = new ApnsController({ bridge: fakeBridge({ checkError: new Error("no api") }) });
  assert.equal((await broken.register()).state, "unavailable");
});

test("malformed tokens are rejected and do not change state", async () => {
  const controller = new ApnsController({ bridge: fakeBridge() });
  await controller.register();
  assert.equal(controller.acceptToken({ value: "not-a-token" }), false);
  assert.equal(controller.acceptToken({ value: "" }), false);
  assert.equal(controller.describe().registered, false);
  assert.equal(controller.state, "registering");
});

test("an expired token is dropped, reported, and re-registration is suggested", async () => {
  const controller = new ApnsController({ bridge: fakeBridge(), now: () => 10 });
  await controller.register();
  controller.acceptToken({ value: TOKEN });

  const result = controller.expire("410-unregistered");
  assert.equal(result.state, "expired");
  assert.equal(result.fallback, "inbox");
  assert.equal(result.shouldReRegister, true);
  assert.equal(controller.describe().registered, false);
  assert.match(result.message ?? "", /inbox/i);

  assert.equal(controller.acceptToken({ value: OTHER_TOKEN }), true);
  assert.equal(controller.state, "registered");
});

test("a registration error notifies listeners and keeps the inbox served", async () => {
  const controller = new ApnsController({ bridge: fakeBridge() });
  const errors: string[] = [];
  controller.onToken({
    onToken: () => undefined,
    onRegistrationError: (error) => errors.push(error.code),
  });
  const result = controller.registrationFailed({ code: "BadDeviceToken", message: "bad token" });
  assert.equal(result.state, "expired");
  assert.equal(result.fallback, "inbox");
  assert.deepEqual(errors, ["BadDeviceToken"]);
});

test("token status ages into stale and returns to none after expiry", async () => {
  let now = 1_000;
  const controller = new ApnsController({ bridge: fakeBridge(), now: () => now, tokenTtlMs: 500 });
  assert.equal(controller.tokenStatus(), "none");
  await controller.register();
  controller.acceptToken({ value: TOKEN });
  assert.equal(controller.tokenStatus(), "fresh");
  now += 501;
  assert.equal(controller.tokenStatus(), "stale");
  controller.expire("ttl");
  assert.equal(controller.tokenStatus(), "none");
});

test("nothing exposes the raw token, and listeners can unsubscribe", async () => {
  const controller = new ApnsController({ bridge: fakeBridge() });
  const seen: ApnsToken[] = [];
  const off = controller.onToken({ onToken: (token) => seen.push(token) });
  await controller.register();
  controller.acceptToken({ value: TOKEN });
  off();
  controller.expire("bad-device-token");
  controller.acceptToken({ value: OTHER_TOKEN });
  assert.equal(seen.length, 1);
  assert.ok(!JSON.stringify(controller.describe()).includes(TOKEN));
  assert.ok(!JSON.stringify(controller.describe()).includes(OTHER_TOKEN));
});

test("unregister clears the token and delegates to the bridge", async () => {
  const bridge = fakeBridge();
  const controller = new ApnsController({ bridge });
  await controller.register();
  controller.acceptToken({ value: TOKEN });
  await controller.unregister();
  assert.equal(controller.state, "idle");
  assert.equal(controller.describe().registered, false);
  assert.ok(bridge.calls.includes("unregister"));
});
