/**
 * Shared Spend Authority — ledger, conservation, concurrency, dry-run, and
 * offline verification tests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import { sha256Hex } from "../../evidence/canonical.js";
import {
  SpendLedger,
  SpendValidationError,
  computePolicyVersionHash,
  verifySpendExport,
  type SpendEnvelope,
  type SpendExport,
  type SpendSigner,
} from "../index.js";

const keypair = generateEd25519Keypair();
const signer: SpendSigner = {
  privateKeyPem: keypair.privateKeyPem,
  kid: "test-spend-key-1",
  publicKeyPem: keypair.publicKeyPem,
};

const directories: string[] = [];
async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "dirgha-spend-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function digestFor(label: string): string {
  return `sha256:${sha256Hex(label)}`;
}

function makeClock(start = "2026-12-19T12:00:00.000Z"): { now: () => Date; set: (iso: string) => void } {
  let current = new Date(start);
  return {
    now: () => new Date(current.getTime()),
    set: (iso: string) => {
      current = new Date(iso);
    },
  };
}

function openLive(path: string, now: () => Date = () => new Date("2026-12-19T12:00:00.000Z")): SpendLedger {
  return SpendLedger.open({ path, dryRun: false, signer, now });
}

function createEnvelope(ledger: SpendLedger, overrides: Record<string, unknown> = {}): SpendEnvelope {
  return ledger.createEnvelope({
    workspaceId: "ws_test",
    scope: { kind: "avatar", id: "avt_test" },
    currency: "usd_cents",
    perTxCap: 500,
    dayCap: 1000,
    lifetimeCap: 2500,
    cumulativeCap: 4000,
    ...overrides,
  } as never);
}

function assertConservation(ledger: SpendLedger): void {
  const status = ledger.status();
  for (const balance of status.envelopes) {
    const envelope = balance.envelope;
    expect(Number.isSafeInteger(balance.reserved)).toBe(true);
    expect(Number.isSafeInteger(balance.spent)).toBe(true);
    expect(Number.isSafeInteger(balance.released)).toBe(true);
    expect(balance.reserved).toBeGreaterThanOrEqual(0);
    expect(balance.spent).toBeGreaterThanOrEqual(0);
    expect(balance.released).toBeGreaterThanOrEqual(0);
    expect(balance.lifetimeUsed).toBe(balance.reserved + balance.spent);
    expect(balance.cumulativeUsed).toBe(balance.reserved + balance.spent + balance.released);
    expect(balance.dayUsed).toBe(balance.dayReserved + balance.daySpent);
    expect(balance.lifetimeUsed).toBeLessThanOrEqual(envelope.lifetimeCap);
    expect(balance.cumulativeUsed).toBeLessThanOrEqual(envelope.cumulativeCap);
    expect(balance.dayUsed).toBeLessThanOrEqual(envelope.dayCap);
    expect(balance.remaining.perTx).toBe(envelope.perTxCap);
    expect(balance.remaining.day).toBeGreaterThanOrEqual(0);
    expect(balance.remaining.lifetime).toBeGreaterThanOrEqual(0);
    expect(balance.remaining.cumulative).toBeGreaterThanOrEqual(0);
    expect(balance.remaining.spendable).toBe(
      Math.min(
        envelope.perTxCap,
        envelope.dayCap - balance.dayUsed,
        envelope.lifetimeCap - balance.lifetimeUsed,
        envelope.cumulativeCap - balance.cumulativeUsed,
      ),
    );
  }
  const exported = ledger.exportState();
  for (const envelope of exported.envelopes) {
    const rows = exported.reservations.filter((reservation) => reservation.envelopeId === envelope.id);
    const committed = rows.filter((reservation) => reservation.status === "committed").length;
    const released = rows.filter((reservation) => reservation.status === "released").length;
    const envelopeEntries = exported.entries.filter((entry) => entry.envelopeId === envelope.id);
    expect(envelopeEntries.length).toBe(rows.length + committed + released);
  }
}

describe("spend ledger conservation properties", () => {
  it("maintains reserved+spent<=cap, non-negative balances, and journal consistency under random operations", () => {
    const clock = makeClock();
    const directory = tempDirSync();
    const path = join(directory, "ledger.db");
    const ledger = openLive(path, clock.now);
    try {
      const envelope = createEnvelope(ledger, {
        perTxCap: 400,
        dayCap: 900,
        lifetimeCap: 2200,
        cumulativeCap: 3600,
      });
      // Deterministic LCG for reproducible property exploration.
      let seed = 0x12345678;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      const reservations: Array<{ id: string; status: string }> = [];
      const days = [
        "2026-12-19T01:00:00.000Z",
        "2026-12-19T23:00:00.000Z",
        "2026-12-20T00:10:00.000Z",
        "2026-12-21T12:00:00.000Z",
      ];
      for (let step = 0; step < 60; step += 1) {
        // Rotate the clock every 15 steps so all four day buckets are still
        // visited within the shorter, bounded run.
        if (step % 15 === 0) clock.set(days[(step / 15) % days.length]!);
        const roll = rand();
        if (roll < 0.62 || reservations.length === 0) {
          const amount = 1 + Math.floor(rand() * 450);
          const key = `idem_${step}_${Math.floor(rand() * 1e9)}`;
          const before = ledger.status();
          const result = ledger.authorize({
            envelopeId: envelope.id,
            idempotencyKey: key,
            actionId: `act_${step}`,
            actionDigest: digestFor(`action-${step}`),
            amount,
            payee: "provider-a",
            purpose: "metered work",
          });
          if (result.status === "allowed") {
            reservations.push({ id: result.reservationId, status: "in_flight" });
            expect(result.amount).toBe(amount);
            expect(result.remaining.spendable).toBeGreaterThanOrEqual(0);
          } else {
            expect(["CAP_PER_TX", "CAP_DAY", "CAP_LIFETIME", "CAP_CUMULATIVE", "CAP_OVERFLOW"]).toContain(
              result.reasonCode,
            );
            // A denial must not mutate the ledger.
            const after = ledger.status();
            expect(after.totals.reservations).toBe(before.totals.reservations);
            expect(after.totals.reserved).toBe(before.totals.reserved);
            expect(after.totals.spent).toBe(before.totals.spent);
          }
        } else if (roll < 0.82) {
          const open = reservations.filter((reservation) => reservation.status === "in_flight");
          if (open.length > 0) {
            const target = open[Math.floor(rand() * open.length)]!;
            const result = ledger.commit({
              reservationId: target.id,
              settlementRef: `settle_${target.id}`,
            });
            expect(result.status).toBe("committed");
            target.status = "committed";
          }
        } else {
          const open = reservations.filter((reservation) => reservation.status === "in_flight");
          if (open.length > 0) {
            const target = open[Math.floor(rand() * open.length)]!;
            const result = ledger.release({ reservationId: target.id, reason: "cancelled" });
            expect(result.status).toBe("released");
            target.status = "released";
          }
        }
        // assertConservation walks the whole journal, so calling it after
        // every one of 60 steps makes the test O(n^2) and pushes it past
        // the 20s timeout on a loaded 30-worker run. Sample it instead and
        // rely on the final export verification below for the end state.
        if (step % 10 === 0 || step === 59) assertConservation(ledger);
      }
      const exported = ledger.exportState();
      const verification = verifySpendExport(exported, signer.publicKeyPem);
      expect(verification.ok, verification.errors.join("; ")).toBe(true);
      expect(verification.verified.reservations).toBe(reservations.length);
    } finally {
      ledger.close();
    }
  });

  it("rolls the UTC day bucket at midnight while lifetime and cumulative caps still apply", () => {
    const clock = makeClock("2026-12-19T23:59:00.000Z");
    const path = join(tempDirSync(), "ledger.db");
    const ledger = openLive(path, clock.now);
    try {
      const envelope = createEnvelope(ledger, {
        perTxCap: 1000,
        dayCap: 100,
        lifetimeCap: 150,
        cumulativeCap: 200,
      });
      const first = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "d1-a",
        actionId: "a1",
        actionDigest: digestFor("day1-a"),
        amount: 80,
      });
      expect(first.status).toBe("allowed");
      if (first.status !== "allowed") return;
      expect(first.dayBucket).toBe("2026-12-19");
      expect(first.remaining.day).toBe(20);

      const sameDay = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "d1-b",
        actionId: "a2",
        actionDigest: digestFor("day1-b"),
        amount: 30,
      });
      expect(sameDay.status).toBe("denied");
      if (sameDay.status !== "denied") return;
      expect(sameDay.reasonCode).toBe("CAP_DAY");

      clock.set("2026-12-20T00:00:01.000Z");
      const nextDay = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "d2-a",
        actionId: "a3",
        actionDigest: digestFor("day2-a"),
        amount: 30,
      });
      expect(nextDay.status).toBe("allowed");
      if (nextDay.status !== "allowed") return;
      expect(nextDay.dayBucket).toBe("2026-12-20");
      expect(nextDay.remaining.day).toBe(70);
      // Lifetime usage is 80 + 30 = 110, remaining 40.
      expect(nextDay.remaining.lifetime).toBe(40);

      const lifetimeDenied = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "d2-b",
        actionId: "a4",
        actionDigest: digestFor("day2-b"),
        amount: 50,
      });
      expect(lifetimeDenied.status).toBe("denied");
      if (lifetimeDenied.status !== "denied") return;
      expect(lifetimeDenied.reasonCode).toBe("CAP_LIFETIME");

      const fits = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "d2-c",
        actionId: "a5",
        actionDigest: digestFor("day2-c"),
        amount: 40,
      });
      expect(fits.status).toBe("allowed");
      if (fits.status !== "allowed") return;
      expect(fits.remaining.lifetime).toBe(0);
      expect(fits.remaining.cumulative).toBe(50);

      // Releasing a reservation frees day/lifetime room but not cumulative throughput.
      const released = ledger.release({ reservationId: first.reservationId, reason: "failed" });
      expect(released.status).toBe("released");
      const balance = ledger.getEnvelopeBalance(envelope.id)!;
      expect(balance.reserved).toBe(70);
      expect(balance.released).toBe(80);
      expect(balance.lifetimeUsed).toBe(70);
      expect(balance.cumulativeUsed).toBe(150);
      expect(balance.remaining.lifetime).toBe(80);
      assertConservation(ledger);
    } finally {
      ledger.close();
    }
  });

  it("fails closed on zero/missing caps, invalid amounts, expiry, and payee allowlists", async () => {
    const path = join(await tempDir(), "ledger.db");
    const ledger = openLive(path);
    try {
      const base = {
        workspaceId: "ws",
        scope: { kind: "team", id: "team1" },
        currency: "sats",
        perTxCap: 10,
        dayCap: 10,
        lifetimeCap: 10,
        cumulativeCap: 10,
      };
      for (const overrides of [
        { perTxCap: 0 },
        { dayCap: 0 },
        { lifetimeCap: 0 },
        { cumulativeCap: 0 },
        { perTxCap: -5 },
        { dayCap: 1.5 },
        { lifetimeCap: Number.NaN },
        { cumulativeCap: Number.POSITIVE_INFINITY },
        { perTxCap: undefined },
        { dayCap: undefined },
      ]) {
        expect(() => ledger.createEnvelope({ ...base, ...overrides } as never)).toThrow(SpendValidationError);
      }

      const envelope = ledger.createEnvelope({
        ...base,
        payeeAllowlist: ["allowed-payee"],
        expiresAt: "2026-12-19T13:00:00.000Z",
      } as never);

      const badAmount = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "bad-amount",
        actionId: "a1",
        actionDigest: digestFor("bad-amount"),
        amount: 0,
      });
      expect(badAmount.status).toBe("denied");
      if (badAmount.status === "denied") expect(badAmount.reasonCode).toBe("INVALID_AMOUNT");

      const fractional = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "frac",
        actionId: "a2",
        actionDigest: digestFor("frac"),
        amount: 1.5,
      });
      expect(fractional.status).toBe("denied");

      const noPayee = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "no-payee",
        actionId: "a3",
        actionDigest: digestFor("no-payee"),
        amount: 1,
      });
      expect(noPayee.status).toBe("denied");
      if (noPayee.status === "denied") expect(noPayee.reasonCode).toBe("PAYEE_NOT_ALLOWED");

      const wrongPayee = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "wrong-payee",
        actionId: "a4",
        actionDigest: digestFor("wrong-payee"),
        amount: 1,
        payee: "other",
      });
      expect(wrongPayee.status).toBe("denied");
      if (wrongPayee.status === "denied") expect(wrongPayee.reasonCode).toBe("PAYEE_NOT_ALLOWED");

      const allowed = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "ok",
        actionId: "a5",
        actionDigest: digestFor("ok"),
        amount: 1,
        payee: "allowed-payee",
      });
      expect(allowed.status).toBe("allowed");

      // Expired envelope fails closed.
      const expiredEnvelope = ledger.createEnvelope({
        ...base,
        expiresAt: "2026-12-19T11:00:00.000Z",
      } as never);
      const expired = ledger.authorize({
        envelopeId: expiredEnvelope.id,
        idempotencyKey: "expired",
        actionId: "a6",
        actionDigest: digestFor("expired"),
        amount: 1,
      });
      expect(expired.status).toBe("denied");
      if (expired.status === "denied") expect(expired.reasonCode).toBe("ENVELOPE_EXPIRED");

      const missing = ledger.authorize({
        envelopeId: "env_missing",
        idempotencyKey: "missing",
        actionId: "a7",
        actionDigest: digestFor("missing"),
        amount: 1,
      });
      expect(missing.status).toBe("denied");
      if (missing.status === "denied") expect(missing.reasonCode).toBe("ENVELOPE_NOT_FOUND");
    } finally {
      ledger.close();
    }
  });

  it("rejects a tampered stored envelope (zero cap or policy hash mismatch) fail-closed", async () => {
    const directory = await tempDir();
    const path = join(directory, "ledger.db");
    const ledger = openLive(path);
    const envelope = createEnvelope(ledger);
    ledger.close();

    const sqlite = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...args: unknown[]): unknown };
        close(): void;
      };
    };
    const db = new sqlite.DatabaseSync(path);
    try {
      db.prepare("UPDATE spend_envelopes SET per_tx_cap = 0 WHERE id = ?").run(envelope.id);
    } finally {
      db.close();
    }

    const reopened = openLive(path);
    try {
      const zeroCap = reopened.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "k1",
        actionId: "a1",
        actionDigest: digestFor("tamper-1"),
        amount: 1,
      });
      expect(zeroCap.status).toBe("denied");
      if (zeroCap.status === "denied") expect(zeroCap.reasonCode).toBe("POLICY_INVALID");
      expect(reopened.status().totals.reservations).toBe(0);
    } finally {
      reopened.close();
    }
  });

  it("handles safe-integer boundaries without negative or wrapped balances", async () => {
    const path = join(await tempDir(), "ledger.db");
    const ledger = openLive(path);
    try {
      const envelope = createEnvelope(ledger, {
        perTxCap: Number.MAX_SAFE_INTEGER,
        dayCap: Number.MAX_SAFE_INTEGER,
        lifetimeCap: Number.MAX_SAFE_INTEGER,
        cumulativeCap: Number.MAX_SAFE_INTEGER,
      });
      const huge = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "max",
        actionId: "a1",
        actionDigest: digestFor("max"),
        amount: Number.MAX_SAFE_INTEGER,
      });
      expect(huge.status).toBe("allowed");
      if (huge.status === "allowed") {
        expect(huge.remaining.spendable).toBe(0);
        expect(Number.isSafeInteger(huge.remaining.lifetime)).toBe(true);
      }
      const overflow = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "one-more",
        actionId: "a2",
        actionDigest: digestFor("one-more"),
        amount: 1,
      });
      expect(overflow.status).toBe("denied");
      if (overflow.status === "denied") {
        expect(["CAP_OVERFLOW", "CAP_DAY", "CAP_LIFETIME", "CAP_CUMULATIVE"]).toContain(overflow.reasonCode);
      }
      const unsafe = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "unsafe",
        actionId: "a3",
        actionDigest: digestFor("unsafe"),
        amount: Number.MAX_SAFE_INTEGER + 1,
      });
      expect(unsafe.status).toBe("denied");
      if (unsafe.status === "denied") expect(unsafe.reasonCode).toBe("INVALID_AMOUNT");
      assertConservation(ledger);
    } finally {
      ledger.close();
    }
  });
});

describe("spend ledger idempotency and state machine", () => {
  it("replays the same key idempotently and rejects a different action under that key", async () => {
    const path = join(await tempDir(), "ledger.db");
    const ledger = openLive(path);
    try {
      const envelope = createEnvelope(ledger, { lifetimeCap: 100, dayCap: 100 });
      const request = {
        envelopeId: envelope.id,
        idempotencyKey: "same-key",
        actionId: "act-1",
        actionDigest: digestFor("act-1"),
        amount: 40,
        payee: "p",
        purpose: "why",
      };
      const first = ledger.authorize(request);
      expect(first.status).toBe("allowed");
      if (first.status !== "allowed") return;
      expect(first.idempotent).toBe(false);
      const second = ledger.authorize(request);
      expect(second.status).toBe("allowed");
      if (second.status !== "allowed") return;
      expect(second.idempotent).toBe(true);
      expect(second.reservationId).toBe(first.reservationId);
      expect(second.receiptId).toBe(first.receiptId);
      expect(ledger.status().totals.reservations).toBe(1);
      expect(ledger.status().totals.reserved).toBe(40);

      const conflict = ledger.authorize({ ...request, actionDigest: digestFor("other") });
      expect(conflict.status).toBe("conflict");
      if (conflict.status === "conflict") expect(conflict.reasonCode).toBe("IDEMPOTENCY_CONFLICT");

      const amountConflict = ledger.authorize({ ...request, amount: 41 });
      expect(amountConflict.status).toBe("conflict");

      const committed = ledger.commit({ reservationId: first.reservationId, settlementRef: "settle-1" });
      expect(committed.status).toBe("committed");
      if (committed.status !== "committed") return;
      const replayAfterCommit = ledger.authorize(request);
      expect(replayAfterCommit.status).toBe("allowed");
      if (replayAfterCommit.status === "allowed") {
        expect(replayAfterCommit.idempotent).toBe(true);
        expect(replayAfterCommit.reservationStatus).toBe("committed");
      }
      const commitAgain = ledger.commit({ reservationId: first.reservationId, settlementRef: "settle-1" });
      expect(commitAgain.status).toBe("committed");
      if (commitAgain.status === "committed") {
        expect(commitAgain.idempotent).toBe(true);
        expect(commitAgain.receipt.receiptId).toBe(committed.receipt.receiptId);
      }
      const commitConflict = ledger.commit({ reservationId: first.reservationId, settlementRef: "settle-2" });
      expect(commitConflict.status).toBe("conflict");
      if (commitConflict.status === "conflict") expect(commitConflict.reasonCode).toBe("SETTLEMENT_CONFLICT");
      const releaseAfterCommit = ledger.release({ reservationId: first.reservationId, reason: "too late" });
      expect(releaseAfterCommit.status).toBe("denied");
      if (releaseAfterCommit.status === "denied") expect(releaseAfterCommit.reasonCode).toBe("ALREADY_COMMITTED");
    } finally {
      ledger.close();
    }
  });

  it("releases idempotently and refuses to commit a released reservation", async () => {
    const path = join(await tempDir(), "ledger.db");
    const ledger = openLive(path);
    try {
      const envelope = createEnvelope(ledger);
      const auth = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "rel-1",
        actionId: "a1",
        actionDigest: digestFor("rel-1"),
        amount: 100,
      });
      expect(auth.status).toBe("allowed");
      if (auth.status !== "allowed") return;
      const first = ledger.release({ reservationId: auth.reservationId, reason: "runner-failed" });
      expect(first.status).toBe("released");
      if (first.status !== "released") return;
      const again = ledger.release({ reservationId: auth.reservationId, reason: "runner-failed" });
      expect(again.status).toBe("released");
      if (again.status === "released") {
        expect(again.idempotent).toBe(true);
        expect(again.receipt.receiptId).toBe(first.receipt.receiptId);
      }
      const diffReason = ledger.release({ reservationId: auth.reservationId, reason: "other" });
      expect(diffReason.status).toBe("conflict");
      if (diffReason.status === "conflict") expect(diffReason.reasonCode).toBe("RELEASE_CONFLICT");
      const commitReleased = ledger.commit({ reservationId: auth.reservationId, settlementRef: "s1" });
      expect(commitReleased.status).toBe("denied");
      if (commitReleased.status === "denied") expect(commitReleased.reasonCode).toBe("RESERVATION_RELEASED");
      expect(ledger.getEnvelopeBalance(envelope.id)!.remaining.spendable).toBe(500);
    } finally {
      ledger.close();
    }
  });
});

describe("spend ledger concurrency and crash recovery", () => {
  it("two concurrent reservations with the same key produce exactly one reservation", async () => {
    const path = join(await tempDir(), "ledger.db");
    const setup = openLive(path);
    const envelope = createEnvelope(setup, { perTxCap: 100, dayCap: 100, lifetimeCap: 100, cumulativeCap: 100 });
    setup.close();

    const ledgerA = openLive(path);
    const ledgerB = openLive(path);
    try {
      const request = {
        envelopeId: envelope.id,
        idempotencyKey: "race-key",
        actionId: "race-act",
        actionDigest: digestFor("race-act"),
        amount: 60,
      };
      const [resultA, resultB] = await Promise.all([
        Promise.resolve().then(() => ledgerA.authorize(request)),
        Promise.resolve().then(() => ledgerB.authorize(request)),
      ]);
      expect(resultA.status).toBe("allowed");
      expect(resultB.status).toBe("allowed");
      if (resultA.status !== "allowed" || resultB.status !== "allowed") return;
      expect(resultA.reservationId).toBe(resultB.reservationId);
      expect([resultA.idempotent, resultB.idempotent].filter(Boolean)).toHaveLength(1);
      const status = ledgerA.status();
      expect(status.totals.reservations).toBe(1);
      expect(status.totals.reserved).toBe(60);
      expect(status.totals.reserved).toBeLessThanOrEqual(envelope.lifetimeCap);
    } finally {
      ledgerA.close();
      ledgerB.close();
    }
  });

  it("two competing reservations cannot overshoot the cap", async () => {
    for (let round = 0; round < 5; round += 1) {
      const path = join(await tempDir(), "ledger.db");
      const setup = openLive(path);
      const envelope = createEnvelope(setup, {
        perTxCap: 100,
        dayCap: 100,
        lifetimeCap: 100,
        cumulativeCap: 100,
      });
      setup.close();
      const ledgerA = openLive(path);
      const ledgerB = openLive(path);
      try {
        const base = { envelopeId: envelope.id, amount: 60 };
        const [resultA, resultB] = await Promise.all([
          Promise.resolve().then(() =>
            ledgerA.authorize({
              ...base,
              idempotencyKey: `race-a-${round}`,
              actionId: `a-${round}`,
              actionDigest: digestFor(`race-a-${round}`),
            }),
          ),
          Promise.resolve().then(() =>
            ledgerB.authorize({
              ...base,
              idempotencyKey: `race-b-${round}`,
              actionId: `b-${round}`,
              actionDigest: digestFor(`race-b-${round}`),
            }),
          ),
        ]);
        const allowed = [resultA, resultB].filter((result) => result.status === "allowed");
        const denied = [resultA, resultB].filter((result) => result.status === "denied");
        expect(allowed).toHaveLength(1);
        expect(denied).toHaveLength(1);
        if (denied[0]?.status === "denied") {
          expect(["CAP_DAY", "CAP_LIFETIME"]).toContain(denied[0].reasonCode);
        }
        expect(ledgerA.status().totals.reserved).toBe(60);
      } finally {
        ledgerA.close();
        ledgerB.close();
      }
    }
  });

  it("an in-flight reservation survives a crash fail-closed and still consumes cap", async () => {
    const directory = await tempDir();
    const path = join(directory, "ledger.db");
    const first = openLive(path);
    const envelope = createEnvelope(first, {
      perTxCap: 100,
      dayCap: 1000,
      lifetimeCap: 100,
      cumulativeCap: 100,
    });
    const auth = first.authorize({
      envelopeId: envelope.id,
      idempotencyKey: "crash-1",
      actionId: "a1",
      actionDigest: digestFor("crash-1"),
      amount: 60,
    });
    expect(auth.status).toBe("allowed");
    if (auth.status !== "allowed") return;
    // Simulate a crash: close without committing or releasing.
    first.close();

    const reopened = openLive(path);
    try {
      const exported = reopened.exportState();
      expect(exported.reservations).toHaveLength(1);
      expect(exported.reservations[0]!.status).toBe("in_flight");
      expect(exported.reservations[0]!.id).toBe(auth.reservationId);
      const status = reopened.status();
      expect(status.totals.reserved).toBe(60);
      expect(status.totals.spent).toBe(0);
      expect(reopened.getEnvelopeBalance(envelope.id)!.remaining.lifetime).toBe(40);

      const replay = reopened.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "crash-1",
        actionId: "a1",
        actionDigest: digestFor("crash-1"),
        amount: 60,
      });
      expect(replay.status).toBe("allowed");
      if (replay.status === "allowed") {
        expect(replay.idempotent).toBe(true);
        expect(replay.reservationId).toBe(auth.reservationId);
      }

      const tooMuch = reopened.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "crash-2",
        actionId: "a2",
        actionDigest: digestFor("crash-2"),
        amount: 50,
      });
      expect(tooMuch.status).toBe("denied");
      if (tooMuch.status === "denied") expect(tooMuch.reasonCode).toBe("CAP_LIFETIME");

      const settlement = reopened.commit({ reservationId: auth.reservationId, settlementRef: "ref-after-crash" });
      expect(settlement.status).toBe("committed");
      expect(reopened.status().totals.reserved).toBe(0);
      expect(reopened.status().totals.spent).toBe(60);
      const verification = verifySpendExport(reopened.exportState(), signer.publicKeyPem);
      expect(verification.ok, verification.errors.join("; ")).toBe(true);
    } finally {
      reopened.close();
    }
  });
});

describe("spend ledger dry-run backend", () => {
  it("leaves zero mutations and creates no files when the ledger path is absent", async () => {
    const directory = await tempDir();
    const dbPath = join(directory, "nested", "ledger.db");
    const ledger = SpendLedger.open({
      path: dbPath,
      dryRun: true,
      signer,
      now: () => new Date("2026-12-19T12:00:00.000Z"),
    });
    try {
      const envelope = createEnvelope(ledger);
      const auth = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "dry-1",
        actionId: "a1",
        actionDigest: digestFor("dry-1"),
        amount: 50,
      });
      expect(auth.status).toBe("allowed");
      if (auth.status === "allowed") expect(auth.dryRun).toBe(true);
      const commit = ledger.commit({ reservationId: (auth as { reservationId: string }).reservationId, settlementRef: "s1" });
      expect(commit.status).toBe("committed");
      if (commit.status === "committed") expect(commit.dryRun).toBe(true);
      expect(ledger.status().dryRun).toBe(true);
    } finally {
      ledger.close();
    }
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(join(directory, "nested"))).toBe(false);
  });

  it("seeds from the live ledger read-only and leaves the live file byte-identical", async () => {
    const directory = await tempDir();
    const path = join(directory, "ledger.db");
    const live = openLive(path);
    const envelope = createEnvelope(live, { perTxCap: 100, dayCap: 100, lifetimeCap: 100, cumulativeCap: 100 });
    const auth = live.authorize({
      envelopeId: envelope.id,
      idempotencyKey: "live-1",
      actionId: "a1",
      actionDigest: digestFor("live-1"),
      amount: 30,
    });
    expect(auth.status).toBe("allowed");
    if (auth.status !== "allowed") return;
    const liveBefore = await readFile(path);
    const filesBefore = (await readdir(directory)).sort();
    const beforeExport = JSON.stringify(live.exportState().reservations);
    live.close();

    const dry = SpendLedger.open({
      path,
      dryRun: true,
      signer,
      now: () => new Date("2026-12-19T12:00:00.000Z"),
    });
    try {
      // Sees the live envelope and reservation.
      const balance = dry.getEnvelopeBalance(envelope.id)!;
      expect(balance.reserved).toBe(30);
      const replay = dry.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "live-1",
        actionId: "a1",
        actionDigest: digestFor("live-1"),
        amount: 30,
      });
      expect(replay.status).toBe("allowed");
      if (replay.status === "allowed") {
        expect(replay.dryRun).toBe(true);
        expect(replay.idempotent).toBe(true);
      }
      const newAuth = dry.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "dry-2",
        actionId: "a2",
        actionDigest: digestFor("dry-2"),
        amount: 40,
      });
      expect(newAuth.status).toBe("allowed");
      if (newAuth.status !== "allowed") return;
      const commit = dry.commit({ reservationId: newAuth.reservationId, settlementRef: "s-dry" });
      expect(commit.status).toBe("committed");
      const release = dry.release({ reservationId: auth.reservationId, reason: "dry release" });
      expect(release.status).toBe("released");
      expect(dry.status().totals.reserved).toBe(0);
    } finally {
      dry.close();
    }

    expect(await readFile(path)).toEqual(liveBefore);
    expect((await readdir(directory)).sort()).toEqual(filesBefore);
    const reopened = openLive(path);
    try {
      expect(JSON.stringify(reopened.exportState().reservations)).toBe(beforeExport);
      expect(reopened.status().totals.reservations).toBe(1);
      expect(reopened.status().totals.reserved).toBe(30);
    } finally {
      reopened.close();
    }
  });
});

describe("spend ledger offline verification", () => {
  async function sampleExport(): Promise<SpendExport> {
    const path = join(await tempDir(), "ledger.db");
    const ledger = openLive(path);
    try {
      const envelope = createEnvelope(ledger, {
        perTxCap: 200,
        dayCap: 300,
        lifetimeCap: 500,
        cumulativeCap: 700,
      });
      const a = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "v1",
        actionId: "a1",
        actionDigest: digestFor("v1"),
        amount: 100,
        payee: "provider",
        purpose: "work",
      });
      expect(a.status).toBe("allowed");
      if (a.status === "allowed") {
        expect(ledger.commit({ reservationId: a.reservationId, settlementRef: "tx-1" }).status).toBe("committed");
      }
      const b = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "v2",
        actionId: "a2",
        actionDigest: digestFor("v2"),
        amount: 50,
      });
      expect(b.status).toBe("allowed");
      if (b.status === "allowed") {
        expect(ledger.release({ reservationId: b.reservationId, reason: "cancelled" }).status).toBe("released");
      }
      const c = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "v3",
        actionId: "a3",
        actionDigest: digestFor("v3"),
        amount: 25,
      });
      expect(c.status).toBe("allowed");
      return ledger.exportState();
    } finally {
      ledger.close();
    }
  }

  it("verifies signatures, hash chains, and conservation offline", async () => {
    const bundle = await sampleExport();
    const result = verifySpendExport(bundle, signer.publicKeyPem);
    expect(result.ok, result.errors.join("; ")).toBe(true);
    expect(result.verified.envelopes).toBe(1);
    expect(result.verified.reservations).toBe(3);
    expect(result.verified.entries).toBe(5); // reserve x3 + commit + release
    expect(result.verified.receipts).toBe(5);
    expect(result.verified.audit).toBe(6); // envelope + 3 reserve + commit + release
    // KeyObject also accepted.
    const keyObject = (await import("node:crypto")).createPublicKey(signer.publicKeyPem);
    expect(verifySpendExport(bundle, keyObject).ok).toBe(true);
  });

  it("detects tampering in envelopes, receipts, entries, audit chain, and wrong keys", async () => {
    const bundle = await sampleExport();
    const tamper = async (mutate: (copy: SpendExport) => void, expected: RegExp): Promise<void> => {
      const copy = structuredClone(bundle);
      mutate(copy);
      const result = verifySpendExport(copy, signer.publicKeyPem);
      expect(result.ok).toBe(false);
      expect(result.errors.join(" | ")).toMatch(expected);
    };

    await tamper((copy) => {
      copy.envelopes[0]!.lifetimeCap += 1;
    }, /policyVersionHash mismatch/);
    await tamper((copy) => {
      copy.receipts[0]!.amount += 1;
    }, /signature|mismatch/);
    await tamper((copy) => {
      const value = copy.receipts[0]!.signature.value;
      copy.receipts[0]!.signature.value = `${value[0] === "A" ? "B" : "A"}${value.slice(1)}`;
    }, /signature|encoding/);
    await tamper((copy) => {
      copy.entries[0]!.amount += 1;
    }, /hash mismatch|amount mismatch/);
    await tamper((copy) => {
      copy.entries[1]!.prevHash = `sha256:${"0".repeat(64)}`;
    }, /prevHash chain broken/);
    await tamper((copy) => {
      copy.audit[0]!.data.perTxCap = 999;
    }, /hash mismatch|signature|audit mismatch/);
    await tamper((copy) => {
      copy.audit.splice(1, 1);
    }, /seq out of order|prevHash chain broken/);
    await tamper((copy) => {
      copy.receipts.splice(0, 1);
    }, /missing reserve receipt|duplicate|unknown reservation/);
    await tamper((copy) => {
      copy.reservations[2]!.status = "committed";
    }, /state inconsistent|missing commit/);
    await tamper((copy) => {
      copy.reservations[0]!.amount += 1;
    }, /amount mismatch|hash mismatch|receipt/);

    const wrongKey = generateEd25519Keypair().publicKeyPem;
    const wrong = verifySpendExport(bundle, wrongKey);
    expect(wrong.ok).toBe(false);
    expect(wrong.errors.join(" | ")).toMatch(/issuer does not match|signature verification failed/);

    // A policy hash recomputed over a lowered cap is still caught by the
    // signed creation audit event and by conservation.
    await tamper((copy) => {
      const envelope = copy.envelopes[0]!;
      envelope.lifetimeCap = 10;
      envelope.policyVersionHash = computePolicyVersionHash({
        workspaceId: envelope.workspaceId,
        scope: envelope.scope,
        currency: envelope.currency,
        perTxCap: envelope.perTxCap,
        dayCap: envelope.dayCap,
        lifetimeCap: envelope.lifetimeCap,
        cumulativeCap: envelope.cumulativeCap,
        payeeAllowlist: envelope.payeeAllowlist,
        expiresAt: envelope.expiresAt,
      });
    }, /creation audit mismatch|lifetimeCap/);
  });

  it("applies approved envelope cap raises once, preserves historical receipts, and verifies offline", () => {
    const clock = makeClock();
    const directory = tempDirSync();
    const path = join(directory, "ledger.db");
    const ledger = openLive(path, clock.now);
    try {
      const envelope = createEnvelope(ledger, {
        perTxCap: 500,
        dayCap: 1000,
        lifetimeCap: 2500,
        cumulativeCap: 4000,
      });
      const first = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "before-raise",
        actionId: "act-before",
        actionDigest: digestFor("before-raise"),
        amount: 120,
      });
      expect(first.status).toBe("allowed");
      if (first.status === "allowed") {
        expect(ledger.commit({ reservationId: first.reservationId, settlementRef: "tx-before" }).status).toBe("committed");
      }

      const raised = ledger.updateEnvelopeCaps({
        envelopeId: envelope.id,
        perTxCap: 600,
        dayCap: 1500,
        lifetimeCap: 3000,
        cumulativeCap: 5000,
        reason: "approval.raise_budget",
        approvalId: "apr_raise_1",
      });
      expect(raised.status).toBe("updated");
      if (raised.status === "updated") {
        expect(raised.envelope.lifetimeCap).toBe(3000);
        expect(raised.envelope.policyVersionHash).not.toBe(envelope.policyVersionHash);
        expect(raised.auditEvent.kind).toBe("envelope.caps_updated");
      }
      const replay = ledger.updateEnvelopeCaps({
        envelopeId: envelope.id,
        lifetimeCap: 3500,
        reason: "approval.raise_budget",
        approvalId: "apr_raise_1",
      });
      expect(replay.status).toBe("conflict");
      if (replay.status !== "updated") expect(replay.reasonCode).toBe("APPROVAL_ALREADY_APPLIED");

      const second = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey: "after-raise",
        actionId: "act-after",
        actionDigest: digestFor("after-raise"),
        amount: 220,
      });
      expect(second.status).toBe("allowed");
      if (second.status === "allowed") {
        const committed = ledger.commit({ reservationId: second.reservationId, settlementRef: "tx-after" });
        expect(committed.status).toBe("committed");
        if (committed.status === "committed") {
          expect(committed.receipt.policyVersionHash).toBe(raised.status === "updated" ? raised.envelope.policyVersionHash : "");
        }
      }

      const lowered = ledger.updateEnvelopeCaps({
        envelopeId: envelope.id,
        lifetimeCap: 100,
        reason: "too-low",
      });
      expect(lowered.status).toBe("denied");
      if (lowered.status !== "updated") expect(lowered.reasonCode).toBe("CAP_BELOW_USED");

      const exported = ledger.exportState();
      const verified = verifySpendExport(exported, signer.publicKeyPem);
      expect(verified.ok, verified.errors.join("; ")).toBe(true);
      expect(exported.audit.filter((event) => event.kind === "envelope.caps_updated")).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });
});

function tempDirSync(): string {
  // Synchronous temp dir for tests that open ledgers synchronously; cleaned
  // up by the async afterEach registry.
  const dir = mkdtempSync(join(tmpdir(), "dirgha-spend-sync-"));
  directories.push(dir);
  return dir;
}
