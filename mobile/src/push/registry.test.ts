import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PushRegistryError,
  PushRegistryValidationError,
  createDeviceTokenRegistry,
  createHttpPushRegistryTransport,
  createMemoryTokenStateStore,
  validateDeviceRegistration,
  type DeviceRefreshInput,
  type DeviceRegistrationInput,
  type PushRegistryTransport,
} from "./registry.ts";
import type { PushLogEntry } from "./types.ts";

const TOKEN_A = "fcm_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "fcm_token_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const REG: DeviceRegistrationInput = {
  workspaceId: "ws_1",
  deviceId: "pixel-8",
  platform: "android",
  token: TOKEN_A,
  appVersion: "2.0.4",
};

function fakeTransport() {
  const calls: Array<{ method: string; input: unknown }> = [];
  let refreshStatus = 200;
  let registerStatus = 201;
  const transport: PushRegistryTransport = {
    async register(input) {
      calls.push({ method: "register", input });
      return { status: registerStatus };
    },
    async refresh(input: DeviceRefreshInput) {
      calls.push({ method: "refresh", input });
      return { status: refreshStatus };
    },
    async deregister(input) {
      calls.push({ method: "deregister", input });
      return { status: 204 };
    },
  };
  return {
    transport,
    calls,
    setRefreshStatus(status: number) {
      refreshStatus = status;
    },
    setRegisterStatus(status: number) {
      registerStatus = status;
    },
  };
}

test("validates device registrations strictly", () => {
  assert.doesNotThrow(() => validateDeviceRegistration(REG));
  assert.throws(
    () => validateDeviceRegistration({ ...REG, token: "short" }),
    PushRegistryValidationError,
  );
  assert.throws(
    () => validateDeviceRegistration({ ...REG, token: "bad token with spaces!!!!!!!!!!!!!!" }),
    PushRegistryValidationError,
  );
  assert.throws(
    () => validateDeviceRegistration({ ...REG, deviceId: "../escape" }),
    PushRegistryValidationError,
  );
  assert.throws(
    () => validateDeviceRegistration({ ...REG, platform: "web" as "android" }),
    PushRegistryValidationError,
  );
  assert.throws(
    () => validateDeviceRegistration({ ...REG, workspaceId: "ws 1" }),
    PushRegistryValidationError,
  );
});

test("register, refresh and deregister update local state and never log the token", async () => {
  const fake = fakeTransport();
  const logs: PushLogEntry[] = [];
  const state = createMemoryTokenStateStore();
  const registry = createDeviceTokenRegistry({
    transport: fake.transport,
    state,
    logger: (entry) => logs.push(entry),
    now: () => new Date("2026-12-19T12:00:00.000Z"),
  });

  const registered = await registry.register(REG);
  assert.deepEqual(registered, { action: "registered", deviceId: "pixel-8", status: 201 });
  assert.equal(registry.currentToken("pixel-8")?.token, TOKEN_A);
  assert.equal(fake.calls[0]?.method, "register");

  const refreshed = await registry.refresh({
    workspaceId: "ws_1",
    deviceId: "pixel-8",
    token: TOKEN_B,
  });
  assert.deepEqual(refreshed, { action: "refreshed", deviceId: "pixel-8", status: 200 });
  assert.equal(registry.currentToken("pixel-8")?.token, TOKEN_B);
  assert.equal(fake.calls[1]?.method, "refresh");

  const removed = await registry.deregister({ workspaceId: "ws_1", deviceId: "pixel-8" });
  assert.equal(removed.status, 204);
  assert.equal(registry.currentToken("pixel-8"), undefined);
  assert.equal(fake.calls[2]?.method, "deregister");

  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes(TOKEN_A), false);
  assert.equal(serializedLogs.includes(TOKEN_B), false);
  assert.equal(serializedLogs.includes("fcm_token"), false);
  assert.ok(logs.some((entry) => entry.event === "push_token_refreshed"));
});

test("syncToken registers first, skips unchanged tokens and refreshes on rotation", async () => {
  const fake = fakeTransport();
  const logs: PushLogEntry[] = [];
  const registry = createDeviceTokenRegistry({
    transport: fake.transport,
    logger: (entry) => logs.push(entry),
  });

  const first = await registry.syncToken(REG);
  assert.equal(first.action, "registered");
  assert.equal(fake.calls.length, 1);

  const unchanged = await registry.syncToken(REG);
  assert.equal(unchanged.action, "unchanged");
  assert.equal(fake.calls.length, 1);

  const rotated = await registry.syncToken({ ...REG, token: TOKEN_B });
  assert.equal(rotated.action, "refreshed");
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[1]?.method, "refresh");
  assert.deepEqual(fake.calls[1]?.input, {
    workspaceId: "ws_1",
    deviceId: "pixel-8",
    token: TOKEN_B,
  });
  assert.equal(registry.currentToken("pixel-8")?.token, TOKEN_B);
  assert.equal(JSON.stringify(logs).includes(TOKEN_B), false);
});

test("syncToken falls back to register when the server forgot the device (404)", async () => {
  const fake = fakeTransport();
  const registry = createDeviceTokenRegistry({ transport: fake.transport });
  await registry.register(REG);
  fake.setRefreshStatus(404);
  const result = await registry.syncToken({ ...REG, token: TOKEN_B });
  assert.equal(result.action, "reregistered");
  assert.equal(fake.calls.at(-1)?.method, "register");
  assert.equal(registry.currentToken("pixel-8")?.token, TOKEN_B);
});

test("failed registry responses throw without leaking token in the error message", async () => {
  const fake = fakeTransport();
  fake.setRegisterStatus(500);
  const registry = createDeviceTokenRegistry({ transport: fake.transport });
  await assert.rejects(
    () => registry.register(REG),
    (error: unknown) =>
      error instanceof PushRegistryError &&
      error.status === 500 &&
      !error.message.includes(TOKEN_A),
  );
});

test("HTTP transport hits the registry routes and keeps the bearer token in the header only", async () => {
  const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 201 });
  }) as typeof fetch;
  const transport = createHttpPushRegistryTransport({
    baseUrl: "https://dirgha.example/",
    bearerToken: "drg_test_bearer_token_1234567890",
    fetchImpl,
  });
  await transport.register(REG);
  await transport.refresh({ workspaceId: "ws_1", deviceId: "pixel-8", token: TOKEN_B });
  await transport.deregister({ workspaceId: "ws_1", deviceId: "pixel-8" });

  assert.equal(requests[0]?.url, "https://dirgha.example/api/v1/push/devices");
  assert.equal(requests[0]?.method, "POST");
  assert.equal(requests[0]?.headers.authorization, "Bearer drg_test_bearer_token_1234567890");
  assert.equal(JSON.parse(requests[0]?.body ?? "{}").token, TOKEN_A);

  assert.equal(
    requests[1]?.url,
    "https://dirgha.example/api/v1/push/devices/pixel-8/refresh",
  );
  assert.equal(requests[1]?.method, "POST");
  assert.equal(JSON.parse(requests[1]?.body ?? "{}").token, TOKEN_B);

  assert.equal(
    requests[2]?.url,
    "https://dirgha.example/api/v1/push/devices/pixel-8?workspaceId=ws_1",
  );
  assert.equal(requests[2]?.method, "DELETE");
});
