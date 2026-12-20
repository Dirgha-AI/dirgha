/**
 * Pairing client: redeem outcomes, device list/rename/revoke, session vault
 * and the guarantee that no secret reaches the logger.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/pairing-client.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PairingClient,
  type PairingHttpRequest,
  type PairingHttpResponse,
  type PairingLogger,
  type PairingSession,
  type PairingTransport,
} from "../src/pairing/client.ts";
import { DeviceManager } from "../src/pairing/devices.ts";
import { MemorySecureStore, PairingSessionVault } from "../src/pairing/session.ts";

const CODE = `pair_${"b".repeat(24)}.${"t".repeat(43)}`;
const SESSION: PairingSession = {
  token: "session-secret-token",
  csrfToken: "csrf-secret-token",
  expiresAt: "2099-01-01T00:00:00.000Z",
};
const DEVICE = {
  id: "mdev_1",
  name: "Pixel 9",
  platform: "android",
  createdAt: "2026-12-19T00:00:00.000Z",
  lastSeenAt: "2026-12-19T00:00:00.000Z",
  revokedAt: null,
  pushRegistered: true,
  current: true,
};

interface Scripted {
  transport: PairingTransport;
  requests: PairingHttpRequest[];
}

function scripted(responses: Array<PairingHttpResponse | Error>): Scripted {
  const requests: PairingHttpRequest[] = [];
  let index = 0;
  return {
    requests,
    async transport(request) {
      requests.push(request);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return next ?? { status: 500 };
    },
  };
}

function json(status: number, body: unknown): PairingHttpResponse {
  return { status, body };
}

test("redeem posts the code and returns the session and device", async () => {
  const s = scripted([json(200, { session: SESSION, device: DEVICE })]);
  const client = new PairingClient(s.transport);
  const outcome = await client.redeem({ code: CODE, deviceName: " Pixel   9 ", platform: "android" });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.session, SESSION);
  assert.equal(outcome.device.id, DEVICE.id);
  assert.equal(s.requests.length, 1);
  assert.equal(s.requests[0]?.method, "POST");
  assert.equal(s.requests[0]?.path, "/api/v1/pairing/redeem");
  const body = s.requests[0]?.body as Record<string, unknown>;
  assert.equal(body.code, CODE);
  assert.equal(body.deviceName, "Pixel 9");
  assert.equal(body.platform, "android");
});

test("redeem maps expired, replayed, rate-limited, invalid and network failures", async () => {
  const cases: Array<[PairingHttpResponse | Error, string]> = [
    [json(410, { error: { code: "gone" } }), "expired"],
    [json(409, { error: { code: "conflict" } }), "replayed"],
    [json(429, { error: { code: "rate_limited", details: { retryAfterSeconds: 42 } } }), "rate_limited"],
    [json(400, { error: { code: "invalid_request" } }), "invalid"],
    [json(401, { error: { code: "unauthenticated" } }), "unauthorized"],
    [json(500, { error: { code: "boom" } }), "server"],
    [new Error("offline"), "network"],
  ];
  for (const [response, reason] of cases) {
    const client = new PairingClient(scripted([response]).transport);
    const outcome = await client.redeem({ code: CODE, deviceName: "Phone" });
    assert.equal(outcome.ok, false);
    if (outcome.ok) continue;
    assert.equal(outcome.reason, reason);
    if (reason === "rate_limited") assert.equal(outcome.retryAfterSeconds, 42);
  }
});

test("the device list, rename and revoke use the session and the right verbs", async () => {
  const s = scripted([
    json(200, { devices: [DEVICE] }),
    json(200, { device: { ...DEVICE, name: "Office iPad" } }),
    json(200, { device: { ...DEVICE, revokedAt: "2026-12-19T00:10:00.000Z" } }),
  ]);
  const client = new PairingClient(s.transport);
  const listed = await client.listDevices(SESSION);
  assert.equal(listed.ok, true);
  if (listed.ok) assert.equal(listed.devices.length, 1);

  const renamed = await client.renameDevice(SESSION, DEVICE.id, "  Office   iPad ");
  assert.equal(renamed.ok, true);
  if (renamed.ok) assert.equal(renamed.device.name, "Office iPad");

  const revoked = await client.revokeDevice(SESSION, DEVICE.id);
  assert.equal(revoked.ok, true);

  assert.deepEqual(
    s.requests.map((request) => [request.method, request.path]),
    [
      ["GET", "/api/v1/mobile/devices"],
      ["PATCH", `/api/v1/mobile/devices/${DEVICE.id}`],
      ["DELETE", `/api/v1/mobile/devices/${DEVICE.id}`],
    ],
  );
  for (const request of s.requests) assert.equal(request.session?.csrfToken, SESSION.csrfToken);
  assert.deepEqual(s.requests[1]?.body, { name: "Office iPad" });
});

test("an empty rename name is rejected locally, without a request", async () => {
  const s = scripted([json(200, { device: DEVICE })]);
  const client = new PairingClient(s.transport);
  const outcome = await client.renameDevice(SESSION, DEVICE.id, "   ");
  assert.deepEqual(outcome, { ok: false, reason: "invalid" });
  assert.equal(s.requests.length, 0);
});

test("a blank redeem name falls back to the default label", async () => {
  const s = scripted([json(200, { session: SESSION, device: DEVICE })]);
  const client = new PairingClient(s.transport);
  await client.redeem({ code: CODE, deviceName: " " });
  assert.equal((s.requests[0]?.body as Record<string, unknown>).deviceName, "Mobile device");
});

test("DeviceManager refuses to call the API without a session", async () => {
  const s = scripted([json(200, { devices: [] })]);
  const manager = new DeviceManager(new PairingClient(s.transport), () => null);
  assert.deepEqual(await manager.list(), { ok: false, reason: "unauthorized" });
  assert.deepEqual(await manager.rename("mdev_1", "Mine"), { ok: false, reason: "unauthorized" });
  assert.deepEqual(await manager.revoke("mdev_1"), { ok: false, reason: "unauthorized" });
  assert.equal(s.requests.length, 0);
});

test("the session vault stores, reloads, expires and clears the session", async () => {
  const store = new MemorySecureStore();
  const vault = new PairingSessionVault(store);
  await vault.save(SESSION);
  assert.deepEqual(await vault.load(Date.parse("2026-12-19T00:00:00.000Z")), SESSION);
  assert.equal(await vault.load(Date.parse("2099-01-02T00:00:00.000Z")), null);
  assert.equal(await store.getItem(PairingSessionVault.KEY), null, "an expired session is cleared");
  await vault.save(SESSION);
  await vault.clear();
  assert.equal(await vault.load(), null);
  await store.setItem(PairingSessionVault.KEY, "not json");
  assert.equal(await vault.load(), null);
});

test("the logger never receives a code, session token, CSRF token or push token", async () => {
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const logger: PairingLogger = {
    warn(message, fields) {
      logs.push({ message, fields: fields ?? {} });
    },
  };
  const s = scripted([
    json(200, { session: SESSION, device: DEVICE }),
    json(429, { error: { code: "rate_limited", details: { retryAfterSeconds: 5 } } }),
    new Error("offline"),
    json(200, { device: { ...DEVICE, revokedAt: "2026-12-19T00:10:00.000Z" } }),
  ]);
  const client = new PairingClient(s.transport, logger);
  await client.redeem({ code: CODE, deviceName: "Phone", pushToken: "push-secret-token" });
  await client.redeem({ code: CODE, deviceName: "Phone" });
  await client.redeem({ code: CODE, deviceName: "Phone" });
  await client.revokeDevice(SESSION, DEVICE.id);

  assert.ok(logs.length >= 2, "failures are logged");
  const serialized = JSON.stringify(logs);
  for (const secret of [CODE, CODE.split(".")[1] as string, SESSION.token, SESSION.csrfToken, "push-secret-token"]) {
    assert.equal(serialized.includes(secret), false, `logger leaked ${secret.slice(0, 6)}…`);
  }
  assert.match(serialized, /rate_limited/);
});
