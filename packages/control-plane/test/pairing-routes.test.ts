/**
 * Pairing over the real HTTP app and a throwaway SQLite database: create,
 * redeem, replay, expiry, rate limit, device list/rename/revoke, and the
 * no-secrets-in-logs guarantee. Push is a recording adapter; the M6 sender is
 * deliberately not a dependency.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/pairing-routes.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sha256Hex } from "../src/lib/crypto.ts";
import type { PushRegistrationPort } from "../src/pairing/push.ts";
import type { PairingLogger } from "../src/pairing/service.ts";
import { registerUser } from "./auth-helpers.ts";
import { api } from "./support.ts";
import { startPairingServer, type PairingTestServer } from "./pairing-support.ts";

interface PairingBody {
  pairing: { code: string; expiresAt: string; deepLink: string };
}

interface RedeemBody {
  session: { token: string; csrfToken: string; expiresAt: string };
  device: { id: string; name: string; pushRegistered: boolean; current: boolean };
}

interface DevicesBody {
  devices: Array<{ id: string; name: string; current: boolean; pushRegistered: boolean }>;
}

const pushCalls: Array<{ deviceId: string; pushToken: string | null }> = [];
const logs: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
let server: PairingTestServer;

function cookieOf(session: { token: string; csrfToken: string }): string {
  return `dirgha_session=${session.token}; dirgha_csrf=${session.csrfToken}`;
}

async function pairDevice(
  label: string,
  options: { deviceName?: string; pushToken?: string } = {},
): Promise<{ ownerCookie: string; ownerCsrf: string; code: string; redeemed: RedeemBody }> {
  const owner = await registerUser(server, `${label}@example.com`);
  const created = await api<PairingBody>(server.baseUrl, "POST", "/api/v1/pairing/codes", {
    cookie: owner.cookie,
    csrf: owner.csrfToken,
    body: { deviceName: options.deviceName ?? `${label} phone` },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const redeemed = await api<RedeemBody>(server.baseUrl, "POST", "/api/v1/pairing/redeem", {
    body: { code: created.body.pairing.code, ...(options.pushToken ? { pushToken: options.pushToken } : {}) },
  });
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  return {
    ownerCookie: owner.cookie,
    ownerCsrf: owner.csrfToken,
    code: created.body.pairing.code,
    redeemed: redeemed.body,
  };
}

before(async () => {
  const push: PushRegistrationPort = {
    unregister(input) {
      pushCalls.push(input);
    },
  };
  const logger: PairingLogger = {
    info(message, fields) {
      logs.push({ level: "info", message, fields: fields ?? {} });
    },
    warn(message, fields) {
      logs.push({ level: "warn", message, fields: fields ?? {} });
    },
  };
  server = await startPairingServer({ pairing: { push, logger } });
});

after(async () => {
  await server.close();
});

test("creating a pairing code requires a session and CSRF", async () => {
  const anonymous = await api(server.baseUrl, "POST", "/api/v1/pairing/codes", { body: {} });
  assert.equal(anonymous.status, 401);

  const user = await registerUser(server, "pair-creator@example.com");
  const noCsrf = await api(server.baseUrl, "POST", "/api/v1/pairing/codes", {
    cookie: user.cookie,
    body: {},
  });
  assert.equal(noCsrf.status, 403);

  const created = await api<PairingBody>(server.baseUrl, "POST", "/api/v1/pairing/codes", {
    cookie: user.cookie,
    csrf: user.csrfToken,
    body: { deviceName: "Pixel 9", platform: "android" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.body.pairing.code, /^pair_[0-9a-f]+\./);
  assert.equal(created.body.pairing.deepLink, `dirgha://pair?code=${encodeURIComponent(created.body.pairing.code)}`);
  assert.ok(Date.parse(created.body.pairing.expiresAt) > server.clock.nowMs);
});

test("a scanned code redeems into a working session and lists the device", async () => {
  const paired = await pairDevice("pair-success", { deviceName: "Pixel 9" });
  assert.equal(paired.redeemed.device.name, "Pixel 9");
  assert.equal(paired.redeemed.device.pushRegistered, false);
  assert.equal("pushToken" in paired.redeemed.device, false, "the push token is never projected");

  const devices = await api<DevicesBody>(server.baseUrl, "GET", "/api/v1/mobile/devices", {
    cookie: `dirgha_session=${paired.redeemed.session.token}`,
  });
  assert.equal(devices.status, 200);
  assert.equal(devices.body.devices.length, 1);
  assert.equal(devices.body.devices[0]?.current, true);
  assert.equal(devices.body.devices[0]?.name, "Pixel 9");

  // Only the hash is at rest; the raw code never reaches the database.
  const [id, secret] = paired.code.split(".");
  const stored = server.repo.pairingCodeById(id as string);
  assert.ok(stored);
  assert.equal(stored.codeHash, sha256Hex(secret as string));
  assert.equal(stored.codeHash.includes(secret as string), false);
  assert.equal(stored.redeemedAt !== null, true);
});

test("a replayed code is rejected and the first session stays valid", async () => {
  const paired = await pairDevice("pair-replay");
  const replay = await api(server.baseUrl, "POST", "/api/v1/pairing/redeem", {
    body: { code: paired.code },
  });
  assert.equal(replay.status, 409);
  const stillValid = await api(server.baseUrl, "GET", "/api/v1/mobile/devices", {
    cookie: `dirgha_session=${paired.redeemed.session.token}`,
  });
  assert.equal(stillValid.status, 200);
});

test("an expired code is rejected", async () => {
  const user = await registerUser(server, "pair-expiry@example.com");
  const created = await api<PairingBody>(server.baseUrl, "POST", "/api/v1/pairing/codes", {
    cookie: user.cookie,
    csrf: user.csrfToken,
    body: {},
  });
  assert.equal(created.status, 201);
  server.clock.advance(120_001);
  const redeemed = await api(server.baseUrl, "POST", "/api/v1/pairing/redeem", {
    body: { code: created.body.pairing.code },
  });
  assert.equal(redeemed.status, 410);
});

test("revoke kills the session and unregisters push", async () => {
  const paired = await pairDevice("pair-revoke", { pushToken: "push-token-revoke" });
  const deviceId = paired.redeemed.device.id;
  const session = paired.redeemed.session;

  const revoked = await api<{ device: { revokedAt: string | null } }>(
    server.baseUrl,
    "DELETE",
    `/api/v1/mobile/devices/${deviceId}`,
    { cookie: cookieOf(session), csrf: session.csrfToken },
  );
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.notEqual(revoked.body.device.revokedAt, null);

  const deadSession = await api(server.baseUrl, "GET", "/api/v1/mobile/devices", {
    cookie: `dirgha_session=${session.token}`,
  });
  assert.equal(deadSession.status, 401, "the revoked session must not authenticate");
  assert.deepEqual(pushCalls.at(-1), { deviceId, pushToken: "push-token-revoke" });

  const secondRevoke = await api(server.baseUrl, "DELETE", `/api/v1/mobile/devices/${deviceId}`, {
    cookie: paired.ownerCookie,
    csrf: paired.ownerCsrf,
  });
  assert.equal(secondRevoke.status, 404);
});

test("devices can be renamed, validated and are user-scoped", async () => {
  const paired = await pairDevice("pair-rename");
  const deviceId = paired.redeemed.device.id;

  const renamed = await api<{ device: { name: string } }>(
    server.baseUrl,
    "PATCH",
    `/api/v1/mobile/devices/${deviceId}`,
    {
      cookie: cookieOf(paired.redeemed.session),
      csrf: paired.redeemed.session.csrfToken,
      body: { name: "  Office   iPad  " },
    },
  );
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.device.name, "Office iPad");

  const empty = await api(server.baseUrl, "PATCH", `/api/v1/mobile/devices/${deviceId}`, {
    cookie: cookieOf(paired.redeemed.session),
    csrf: paired.redeemed.session.csrfToken,
    body: { name: "   " },
  });
  assert.equal(empty.status, 400);

  const stranger = await registerUser(server, "pair-stranger@example.com");
  const foreign = await api(server.baseUrl, "PATCH", `/api/v1/mobile/devices/${deviceId}`, {
    cookie: stranger.cookie,
    csrf: stranger.csrfToken,
    body: { name: "Mine now" },
  });
  assert.equal(foreign.status, 404);
});

test("redeem attempts are rate limited", async () => {
  const limited = await startPairingServer({ pairing: { redeemLimit: 3 } });
  try {
    const attempt = () =>
      api(limited.baseUrl, "POST", "/api/v1/pairing/redeem", {
        body: { code: `pair_deadbeef.${"z".repeat(43)}` },
      });
    for (let i = 0; i < 3; i += 1) assert.equal((await attempt()).status, 400);
    const blocked = await attempt();
    assert.equal(blocked.status, 429);
    assert.equal((blocked.body as { error: { code: string } }).error.code, "rate_limited");
  } finally {
    await limited.close();
  }
});

test("pairing logs and responses never contain the code or session secrets", async () => {
  const consoleLines: string[] = [];
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const capture = (...args: unknown[]) => {
    consoleLines.push(args.map(String).join(" "));
  };
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  console.error = capture;
  try {
    const paired = await pairDevice("pair-secrets", { pushToken: "push-secret-token" });
    await api(server.baseUrl, "DELETE", `/api/v1/mobile/devices/${paired.redeemed.device.id}`, {
      cookie: cookieOf(paired.redeemed.session),
      csrf: paired.redeemed.session.csrfToken,
    });
    const allLogs = [...consoleLines, JSON.stringify(logs)].join("\n");
    for (const secret of [
      paired.code,
      paired.code.split(".")[1] as string,
      paired.redeemed.session.token,
      paired.redeemed.session.csrfToken,
      "push-secret-token",
    ]) {
      assert.equal(allLogs.includes(secret), false, `a log line leaked ${secret.slice(0, 6)}…`);
    }
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
  }
});
