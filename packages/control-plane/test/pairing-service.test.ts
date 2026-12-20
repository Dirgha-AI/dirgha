/**
 * Pairing semantics against a fake store and a fake clock: TTL, replay,
 * per-code attempt lock, per-client rate limit, and revoke that kills the
 * session and unregisters push. No HTTP and no database, so each rule fails
 * on its own.
 *
 * Run with:
 *   node --experimental-strip-types --test packages/control-plane/test/pairing-service.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PairingError,
  PairingService,
  type PairingLogger,
  type PairingSessionPort,
} from "../src/pairing/service.ts";
import type { PairingStore } from "../src/pairing/store.ts";
import type { PairedDeviceRow, PairingCodeRow } from "../src/types.ts";

const USER = "usr_pairing";

function makeClock(startIso = "2026-12-19T00:00:00.000Z") {
  let nowMs = Date.parse(startIso);
  return {
    now: () => new Date(nowMs),
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

/** In-memory store; deliberately returns live rows so tests can inspect them. */
class FakePairingStore implements PairingStore {
  readonly codes = new Map<string, PairingCodeRow>();
  readonly devices = new Map<string, PairedDeviceRow>();
  private seq = 0;

  insertCode(input: Parameters<PairingStore["insertCode"]>[0]): PairingCodeRow {
    const row: PairingCodeRow = {
      ...input,
      platform: input.platform ?? null,
      redeemedAt: null,
      redeemedSessionId: null,
      failedAttempts: 0,
    };
    this.codes.set(row.id, row);
    return row;
  }

  codeById(id: string): PairingCodeRow | undefined {
    return this.codes.get(id);
  }

  consumeCode(input: { id: string; redeemedAt: string; sessionId: string }): boolean {
    const row = this.codes.get(input.id);
    if (!row || row.redeemedAt) return false;
    row.redeemedAt = input.redeemedAt;
    row.redeemedSessionId = input.sessionId;
    return true;
  }

  recordFailedAttempt(id: string): number {
    const row = this.codes.get(id) as PairingCodeRow;
    row.failedAttempts += 1;
    return row.failedAttempts;
  }

  insertDevice(input: Parameters<PairingStore["insertDevice"]>[0]): PairedDeviceRow {
    const row: PairedDeviceRow = {
      ...input,
      platform: input.platform ?? null,
      pushToken: input.pushToken ?? null,
      revokedAt: null,
    };
    this.devices.set(row.id, row);
    return row;
  }

  deviceById(id: string): PairedDeviceRow | undefined {
    return this.devices.get(id);
  }

  listDevices(userId: string): PairedDeviceRow[] {
    return [...this.devices.values()].filter((row) => row.userId === userId && !row.revokedAt);
  }

  renameDevice(input: { id: string; userId: string; name: string; at: string }): PairedDeviceRow | undefined {
    const row = this.devices.get(input.id);
    if (!row || row.userId !== input.userId || row.revokedAt) return undefined;
    row.name = input.name;
    row.lastSeenAt = input.at;
    return row;
  }

  revokeDevice(input: { id: string; userId: string; at: string }): PairedDeviceRow | undefined {
    const row = this.devices.get(input.id);
    if (!row || row.userId !== input.userId || row.revokedAt) return undefined;
    row.revokedAt = input.at;
    return row;
  }

  clearPushToken(id: string): void {
    const row = this.devices.get(id);
    if (row) row.pushToken = null;
  }
}

class FakeSessions implements PairingSessionPort {
  readonly issued: Array<{ sessionId: string; userId: string; token: string; csrfToken: string }> = [];
  readonly revoked: string[] = [];
  private seq = 0;

  issue(input: { userId: string; userAgent: string | null; now: Date }): {
    sessionId: string;
    token: string;
    csrfToken: string;
    expiresAt: string;
  } {
    this.seq += 1;
    const issued = {
      sessionId: `sess_pair_${this.seq}`,
      userId: input.userId,
      token: `session-secret-${this.seq}`,
      csrfToken: `csrf-secret-${this.seq}`,
      expiresAt: new Date(input.now.getTime() + 3_600_000).toISOString(),
    };
    this.issued.push(issued);
    return issued;
  }

  revoke(sessionId: string): void {
    this.revoked.push(sessionId);
  }
}

interface Harness {
  service: PairingService;
  store: FakePairingStore;
  sessions: FakeSessions;
  clock: ReturnType<typeof makeClock>;
  pushCalls: Array<{ deviceId: string; pushToken: string | null }>;
  logs: Array<{ level: string; message: string; fields: Record<string, unknown> }>;
}

function harness(overrides: { redeemLimit?: number; codeAttemptLimit?: number } = {}): Harness {
  const store = new FakePairingStore();
  const sessions = new FakeSessions();
  const clock = makeClock();
  const pushCalls: Harness["pushCalls"] = [];
  const logs: Harness["logs"] = [];
  const logger: PairingLogger = {
    info(message, fields) {
      logs.push({ level: "info", message, fields: fields ?? {} });
    },
    warn(message, fields) {
      logs.push({ level: "warn", message, fields: fields ?? {} });
    },
  };
  const service = new PairingService({
    store,
    sessions,
    push: {
      unregister(input) {
        pushCalls.push(input);
      },
    },
    now: clock.now,
    logger,
    ttlSeconds: 120,
    ...overrides,
  });
  return { service, store, sessions, clock, pushCalls, logs };
}

function isPairingError(code: string) {
  return (error: unknown): boolean => error instanceof PairingError && error.code === code;
}

test("a code redeems once and a replay is rejected as used", async () => {
  const h = harness();
  const created = h.service.createCode({ userId: USER, deviceName: "Pixel 9" });
  const redeemed = await h.service.redeem({ code: created.code, clientKey: "ip-1" });
  assert.equal(redeemed.device.name, "Pixel 9");
  assert.equal(redeemed.device.userId, USER);
  assert.match(redeemed.sessionToken, /^session-secret-/);
  await assert.rejects(
    h.service.redeem({ code: created.code, clientKey: "ip-1" }),
    isPairingError("code_used"),
  );
  assert.equal(h.sessions.issued.length, 1, "a replay must not mint a second session");
});

test("an expired code is rejected after its TTL", async () => {
  const h = harness();
  const created = h.service.createCode({ userId: USER });
  h.clock.advance(120_001);
  await assert.rejects(
    h.service.redeem({ code: created.code, clientKey: "ip-1" }),
    isPairingError("expired_code"),
  );
  assert.equal(h.sessions.issued.length, 0);
});

test("wrong secrets are counted and lock the code", async () => {
  const h = harness({ codeAttemptLimit: 3 });
  const created = h.service.createCode({ userId: USER });
  const [id] = created.code.split(".");
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await assert.rejects(
      h.service.redeem({ code: `${id}.${"x".repeat(43)}`, clientKey: `ip-${attempt}` }),
      (error: unknown) => error instanceof PairingError,
    );
  }
  assert.equal(h.store.codes.get(id as string)?.failedAttempts, 3);
  await assert.rejects(
    h.service.redeem({ code: created.code, clientKey: "ip-ok" }),
    isPairingError("rate_limited"),
    "the lock applies even to the correct secret",
  );
});

test("redeem attempts are rate limited per client and recover after the window", async () => {
  const h = harness({ redeemLimit: 3 });
  const attempt = (clientKey: string) =>
    h.service.redeem({ code: `pair_deadbeef.${"y".repeat(43)}`, clientKey });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(attempt("ip-busy"), isPairingError("invalid_code"));
  }
  await assert.rejects(attempt("ip-busy"), isPairingError("rate_limited"));
  h.clock.advance(60_001);
  await assert.rejects(attempt("ip-busy"), isPairingError("invalid_code"));
});

test("revoke kills the paired session and unregisters push", async () => {
  const h = harness();
  const created = h.service.createCode({ userId: USER, deviceName: "iPhone" });
  const redeemed = await h.service.redeem({
    code: created.code,
    clientKey: "ip-1",
    pushToken: "push-secret-token",
  });
  assert.equal(h.service.listDevices(USER).length, 1);

  const revoked = await h.service.revokeDevice({ userId: USER, deviceId: redeemed.device.id });
  assert.equal(revoked.revokedAt !== null, true);
  assert.deepEqual(h.sessions.revoked, [redeemed.device.sessionId]);
  assert.deepEqual(h.pushCalls, [{ deviceId: redeemed.device.id, pushToken: "push-secret-token" }]);
  assert.equal(h.store.devices.get(redeemed.device.id)?.pushToken, null);
  assert.equal(h.service.listDevices(USER).length, 0);
  await assert.rejects(
    h.service.revokeDevice({ userId: USER, deviceId: redeemed.device.id }),
    isPairingError("device_not_found"),
  );
});

test("a failing push adapter never keeps a revoked session alive", async () => {
  const h = harness();
  const throwing = new PairingService({
    store: h.store,
    sessions: h.sessions,
    now: h.clock.now,
    push: {
      unregister() {
        throw new Error("push sender down");
      },
    },
    logger: {
      info() {},
      warn(message) {
        h.logs.push({ level: "warn", message, fields: {} });
      },
    },
  });
  const created = throwing.createCode({ userId: USER });
  const redeemed = await throwing.redeem({ code: created.code, clientKey: "ip-1" });
  const revoked = await throwing.revokeDevice({ userId: USER, deviceId: redeemed.device.id });
  assert.equal(revoked.revokedAt !== null, true);
  assert.deepEqual(h.sessions.revoked, [redeemed.device.sessionId]);
});

test("the store only ever holds the code hash, and logs never carry secrets", async () => {
  const h = harness();
  const created = h.service.createCode({ userId: USER, deviceName: "Pixel" });
  const secret = created.code.split(".")[1] as string;
  assert.equal(h.store.codes.size, 1);
  const stored = [...h.store.codes.values()][0] as PairingCodeRow;
  assert.notEqual(stored.codeHash, secret);
  assert.equal(JSON.stringify([...h.store.codes.values()]).includes(secret), false);

  const redeemed = await h.service.redeem({
    code: created.code,
    clientKey: "ip-1",
    pushToken: "push-secret-token",
  });
  await h.service.revokeDevice({ userId: USER, deviceId: redeemed.device.id });

  assert.ok(h.logs.length > 0, "the service is expected to log ids for the audit trail");
  const logged = JSON.stringify(h.logs);
  for (const secretValue of [
    created.code,
    secret,
    redeemed.sessionToken,
    redeemed.csrfToken,
    "push-secret-token",
  ]) {
    assert.equal(logged.includes(secretValue), false, `log leaked ${secretValue.slice(0, 6)}…`);
  }
});

test("devices are user-scoped: another user can neither rename nor revoke them", async () => {
  const h = harness();
  const created = h.service.createCode({ userId: USER });
  const redeemed = await h.service.redeem({ code: created.code, clientKey: "ip-1" });
  assert.equal(h.service.listDevices("usr_other").length, 0);
  assert.throws(
    () => h.service.renameDevice({ userId: "usr_other", deviceId: redeemed.device.id, name: "Mine" }),
    isPairingError("device_not_found"),
  );
  await assert.rejects(
    h.service.revokeDevice({ userId: "usr_other", deviceId: redeemed.device.id }),
    isPairingError("device_not_found"),
  );
  assert.deepEqual(h.sessions.revoked, []);
});
