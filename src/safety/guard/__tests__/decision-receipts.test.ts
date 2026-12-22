/**
 * Guard decision receipts and signed decision-log head pins: every verdict
 * is receipted and offline-verifiable, receipt failures fail closed, and a
 * truncated decision log is detected by the pinned head.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeDecisionLogRecordHash,
  createGuard,
  createGuardAdapter,
  createGuardDecisionLog,
  createGuardDecisionLogHead,
  emitGuardDecisionReceipt,
  verifyGuardDecisionLogHead,
  verifyGuardDecisionReceipt,
  verifyDecisionLogFile,
  verifyDecisionLogRecords,
  verifyDecisionLogText,
  buildGuardDecisionReceiptPayload,
  computeGuardActionDigest,
  GUARD_DECISION_LOG_HEAD_SCHEMA,
  type GuardCall,
} from "../index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-guard-receipts-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const KEY_ID = "guard-test-2026";
const seed = Buffer.alloc(32, 0x2a);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

function fixedClock() {
  let tick = 0;
  let id = 0;
  return {
    now: () => new Date(Date.UTC(2026, 11, 19, 0, 0, tick++)),
    decisionId: () => `dec-${id++}`,
  };
}

const ALLOW_CALL: GuardCall = { tool: "fs_read", action: "read", target: "src/index.ts" };
const ASK_CALL: GuardCall = { tool: "shell", action: "exec", target: "echo hi" };
const DENY_CALL: GuardCall = { tool: "fs_write", action: "write", target: "../escape.txt" };

function makeGuard() {
  const cwd = makeTempDir("dirgha-guard-receipts-cwd-");
  const home = makeTempDir("dirgha-guard-receipts-home-");
  return { cwd, home, guard: createGuard({ cwd, homeDir: home, policyVersion: "receipts.v1" }) };
}

describe("Guard decision receipts", () => {
  it("receipts allow, ask and deny decisions and verifies them offline", async () => {
    const { guard } = makeGuard();
    const clock = fixedClock();
    const lines: string[] = [];
    const log = createGuardDecisionLog({
      writer: async (line) => {
        lines.push(line);
      },
      now: clock.now,
      decisionId: clock.decisionId,
      auditWriter: async () => {},
      receipts: {
        signer: { keyId: KEY_ID, privateKey },
        issuedAt: () => "2026-12-19T00:00:00.000Z",
        nonce: () => "nonce-000000000000",
      },
    });

    for (const [call, effect] of [
      [ALLOW_CALL, "allow"],
      [ASK_CALL, "ask"],
      [DENY_CALL, "deny"],
    ] as const) {
      const decision = guard.check(call);
      expect(decision.effect).toBe(effect);
      const record = await log.append({ decision, call, module: "test-module" });
      expect(record.effect).toBe(effect);
      expect(record.receipt).toBeDefined();
      const verified = verifyGuardDecisionReceipt(record.receipt, {
        keyResolver: trust().resolver(),
        decision,
        module: "test-module",
      });
      expect(verified).toMatchObject({
        ok: true,
        reason: "ok",
        format: "canonical",
        trust: "ed25519-verified",
        state: "verified",
        key_id: KEY_ID,
      });
      // Payload is bound to the verdict and rule ids.
      expect(verified.payload).toMatchObject({
        module: "test-module",
        verdict: effect,
        rule_ids: [...decision.ruleIds].sort(),
        action_digest: computeGuardActionDigest(decision),
      });
    }

    expect(lines).toHaveLength(3);
    expect(await log.verify()).toMatchObject({ valid: true, count: 3 });
    // With trust material every embedded receipt is verified and bound.
    expect(await log.verify({ keyResolver: trust().resolver() })).toMatchObject({
      valid: true,
      count: 3,
    });

    // A valid receipt replayed onto another record fails the binding.
    const records = log.records();
    const swapped = records.map((record) => ({ ...record }));
    swapped[2] = {
      ...swapped[2]!,
      receipt: records[0]!.receipt,
    } as (typeof swapped)[number];
    swapped[2]!.hash = computeDecisionLogRecordHash(swapped[2]!);
    expect(
      verifyDecisionLogRecords(swapped, { keyResolver: trust().resolver() }),
    ).toMatchObject({
      valid: false,
      reason: "receipt_binding_mismatch_at_seq_2",
    });
  });

  it("keeps the receipt payload deterministic (no wall clock or random ids)", () => {
    const { guard } = makeGuard();
    const decision = guard.check(ALLOW_CALL);
    const signer = { keyId: KEY_ID, privateKey };
    const first = emitGuardDecisionReceipt({
      decision,
      module: "test-module",
      signer,
      issuedAt: "2026-12-19T00:00:00.000Z",
      nonce: "nonce-aaaaaaaaaaaa",
    });
    const second = emitGuardDecisionReceipt({
      decision,
      module: "test-module",
      signer,
      issuedAt: "2027-01-01T12:34:56.000Z",
      nonce: "nonce-bbbbbbbbbbbb",
    });
    expect(second.payload).toEqual(first.payload);
    expect(second.payload_sha256).toBe(first.payload_sha256);
    // Envelope fields differ, the signed body does not.
    expect(second.signature).not.toBe(first.signature);
    expect(JSON.stringify(first.payload)).not.toContain("2026");
    expect(JSON.stringify(first.payload)).not.toContain("nonce-");

    // Same decision, same payload; a different decision changes the digest.
    expect(buildGuardDecisionReceiptPayload(decision, "test-module")).toEqual(
      first.payload,
    );
    const deny = guard.check(DENY_CALL);
    expect(computeGuardActionDigest(deny)).not.toBe(computeGuardActionDigest(decision));

    // A valid receipt for one decision does not verify against another.
    const bound = verifyGuardDecisionReceipt(first, {
      keyResolver: trust().resolver(),
      decision: deny,
      module: "test-module",
    });
    expect(bound).toMatchObject({ ok: false, reason: "expected_mismatch" });
  });

  it("fails closed when the ledger write fails", async () => {
    const { guard } = makeGuard();
    const log = createGuardDecisionLog({
      writer: async () => {
        throw new Error("disk full");
      },
      auditWriter: async () => {},
      receipts: {
        signer: { keyId: KEY_ID, privateKey },
        issuedAt: () => "2026-12-19T00:00:00.000Z",
        nonce: () => "nonce-000000000000",
      },
    });
    const adapter = createGuardAdapter<GuardCall>({
      module: "test-module",
      guard,
      log,
      translate: (call) => call,
    });
    const outcome = await adapter.enforce(ALLOW_CALL);
    expect(outcome.logged).toBe(false);
    expect(outcome.auditError).toContain("disk full");
    expect(outcome.decision.effect).toBe("deny");
    expect(outcome.decision.ruleIds).toEqual(["guard.audit_unavailable"]);

    // A deny stays deny when the ledger write fails.
    const denyOutcome = await adapter.enforce(DENY_CALL);
    expect(denyOutcome.logged).toBe(false);
    expect(denyOutcome.decision.effect).toBe("deny");
  });

  it("fails closed when receipt signing fails", async () => {
    const { guard } = makeGuard();
    const log = createGuardDecisionLog({
      writer: async () => {},
      auditWriter: async () => {},
      receipts: {
        signer: { keyId: KEY_ID, privateKey: "not-a-valid-key" },
      },
    });
    const adapter = createGuardAdapter<GuardCall>({
      module: "test-module",
      guard,
      log,
      translate: (call) => call,
    });
    const outcome = await adapter.enforce(ALLOW_CALL);
    expect(outcome.logged).toBe(false);
    expect(outcome.decision.effect).toBe("deny");
    expect(outcome.decision.ruleIds).toEqual(["guard.audit_unavailable"]);
  });

  it("requires a signer when receipts are explicitly enabled", () => {
    expect(() =>
      createGuardDecisionLog({
        writer: async () => {},
        receipts: { enabled: true },
      }),
    ).toThrow(/guard_receipts_requires_signer/);
  });
});

describe("Guard decision-log head pin", () => {
  it("detects prefix truncation that a bare hash chain accepts", async () => {
    const { guard } = makeGuard();
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const clock = fixedClock();
    const log = createGuardDecisionLog({
      path: logPath,
      now: clock.now,
      decisionId: clock.decisionId,
      auditWriter: async () => {},
      receipts: {
        signer: { keyId: KEY_ID, privateKey },
        issuedAt: () => "2026-12-19T00:00:00.000Z",
        nonce: () => "nonce-000000000000",
      },
    });
    for (const call of [ALLOW_CALL, ASK_CALL, DENY_CALL]) {
      await log.append({ decision: guard.check(call), call, module: "test-module" });
    }

    const pin = createGuardDecisionLogHead(log.records(), privateKey, {
      keyId: KEY_ID,
      issuedAt: "2026-12-19T01:00:00.000Z",
    });
    expect(pin.schema).toBe(GUARD_DECISION_LOG_HEAD_SCHEMA);
    expect(pin.count).toBe(3);
    expect(pin.head).toBe(log.head());
    expect(verifyGuardDecisionLogHead(pin, { keyResolver: trust().resolver() })).toMatchObject({
      ok: true,
      reason: "ok",
      trust: "ed25519-verified",
      key_id: KEY_ID,
      count: 3,
      head: log.head(),
    });

    const full = readFileSync(logPath, "utf8");
    expect(
      verifyDecisionLogText(full, { head: pin, keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: true, count: 3, head: pin.head });

    // A truncated tail is a valid chain on its own...
    const truncated = full.trim().split("\n").slice(0, 2).join("\n") + "\n";
    expect(verifyDecisionLogText(truncated)).toMatchObject({ valid: true, count: 2 });
    // ...but not against the signed pin.
    expect(
      verifyDecisionLogText(truncated, { head: pin, keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: false, reason: "head_mismatch", count: 2 });

    // The constructor refuses to extend a truncated log when pinned.
    const truncatedPath = join(dir, "truncated.jsonl");
    writeFileSync(truncatedPath, truncated, "utf8");
    expect(() =>
      createGuardDecisionLog({
        path: truncatedPath,
        pin: { head: pin, keyResolver: trust().resolver() },
      }),
    ).toThrow(/guard_decision_log_invalid: head_mismatch/);

    // Explicit expectedHead/expectedCount pinning keeps working too.
    expect(
      verifyDecisionLogText(truncated, {
        expectedHead: pin.head,
        expectedCount: pin.count,
      }),
    ).toMatchObject({ valid: false, reason: "head_mismatch" });

    // A pin that disagrees with explicit expectations is a conflict.
    expect(
      verifyDecisionLogText(full, {
        head: pin,
        expectedCount: 2,
        keyResolver: trust().resolver(),
      }),
    ).toMatchObject({ valid: false, reason: "head_pin_conflict" });
  });

  it("rejects a tampered pin, an unknown key and a malformed pin", async () => {
    const { guard } = makeGuard();
    const log = createGuardDecisionLog({
      writer: async () => {},
      auditWriter: async () => {},
      receipts: { signer: { keyId: KEY_ID, privateKey } },
      now: () => new Date("2026-12-19T00:00:00.000Z"),
      decisionId: () => "dec-0",
    });
    await log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "test-module",
    });
    const pin = createGuardDecisionLogHead(log.records(), privateKey, {
      keyId: KEY_ID,
      issuedAt: "2026-12-19T01:00:00.000Z",
    });
    expect(
      verifyGuardDecisionLogHead(
        { ...pin, count: 2 },
        { keyResolver: trust().resolver() },
      ),
    ).toMatchObject({ ok: false, reason: "signature_invalid" });

    const otherStore = new TrustStore();
    otherStore.addKey("other-key", publicKeyRawBytes(publicKey));
    expect(
      verifyGuardDecisionLogHead(pin, { keyResolver: otherStore.resolver() }),
    ).toMatchObject({ ok: false, reason: "unknown_key_id" });

    expect(
      verifyGuardDecisionLogHead(
        { ...pin, head: "not-a-hash" },
        { keyResolver: trust().resolver() },
      ),
    ).toMatchObject({ ok: false, reason: "malformed_head" });

    // Without a trust store or pinned key the signature is not trusted.
    expect(verifyGuardDecisionLogHead(pin)).toMatchObject({
      ok: false,
      reason: "trust_store_required",
    });

    // log.headPin() uses the configured signer.
    const fromLog = log.headPin({ issuedAt: "2026-12-19T01:00:00.000Z" });
    expect(fromLog).not.toBeNull();
    expect(fromLog!.count).toBe(1);
    expect(fromLog!.head).toBe(log.head());
  });

  it("verify() applies the signed pin from configuration", async () => {
    const { guard } = makeGuard();
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const log = createGuardDecisionLog({
      path: logPath,
      auditWriter: async () => {},
      now: () => new Date("2026-12-19T00:00:00.000Z"),
      decisionId: () => "dec-0",
      receipts: { signer: { keyId: KEY_ID, privateKey } },
    });
    await log.append({ decision: guard.check(ALLOW_CALL), call: ALLOW_CALL, module: "m" });
    const pin = log.headPin({ issuedAt: "2026-12-19T01:00:00.000Z" })!;
    expect(
      await log.verify({ head: pin, keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: true, count: 1 });

    const truncatedPath = join(dir, "empty.jsonl");
    writeFileSync(truncatedPath, "", "utf8");
    expect(verifyDecisionLogFile(truncatedPath, { head: pin, keyResolver: trust().resolver() })).toMatchObject(
      { valid: false, reason: "head_mismatch", count: 0 },
    );
  });
});
