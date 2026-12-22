/**
 * Concurrent Guard decision-log appends: calls on one log instance, and on
 * separate instances sharing a path in this process, serialize so every record
 * chains from the previous one. A failed append neither writes a partial record
 * nor poisons the queue, and signed receipts still verify.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGuard,
  createGuardDecisionLog,
  GENESIS_HASH,
  verifyDecisionLogFile,
  verifyDecisionLogText,
  verifyGuardDecisionReceipt,
  type GuardCall,
  type GuardDecisionLogRecord,
} from "../index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-guard-concurrency-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const KEY_ID = "guard-concurrency-test-2026";
const seed = Buffer.alloc(32, 0x5c);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

const ALLOW_CALL: GuardCall = { tool: "fs_read", action: "read", target: "src/index.ts" };
const ASK_CALL: GuardCall = { tool: "shell", action: "exec", target: "echo hi" };
const DENY_CALL: GuardCall = { tool: "fs_write", action: "write", target: "../escape.txt" };
const CALLS: GuardCall[] = [ALLOW_CALL, ASK_CALL, DENY_CALL, ALLOW_CALL, ASK_CALL, DENY_CALL];

function makeGuard() {
  return createGuard({
    cwd: makeTempDir("dirgha-guard-concurrency-cwd-"),
    homeDir: makeTempDir("dirgha-guard-concurrency-home-"),
    policyVersion: "concurrency.v1",
  });
}

function assertChain(records: GuardDecisionLogRecord[]): void {
  expect(records.map((record) => record.seq)).toEqual(
    records.map((_, index) => index),
  );
  expect(records[0]?.prevHash).toBe(GENESIS_HASH);
  for (let i = 1; i < records.length; i++) {
    expect(records[i]!.prevHash).toBe(records[i - 1]!.hash);
  }
}

async function waitTicks(ticks: number): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe("Guard decision-log concurrent appends", () => {
  it("serializes Promise.all appends on one instance with signed receipts", async () => {
    const guard = makeGuard();
    const path = join(makeTempDir(), "guard-decisions.jsonl");
    const audits: Array<Record<string, unknown>> = [];
    const log = createGuardDecisionLog({
      path,
      auditWriter: async (entry) => {
        audits.push(entry);
      },
      receipts: {
        signer: { keyId: KEY_ID, privateKey },
        issuedAt: () => "2026-12-22T00:00:00.000Z",
        nonce: () => "nonce-000000000000",
      },
    });
    const decisions = CALLS.map((call) => guard.check(call));

    const appended = await Promise.all(
      CALLS.map((call, index) =>
        log.append({
          decision: decisions[index]!,
          call,
          module: "test-module",
        }),
      ),
    );

    expect(appended).toHaveLength(CALLS.length);
    assertChain(appended);
    expect(audits.map((entry) => (entry.guard as { seq: number }).seq)).toEqual(
      CALLS.map((_, index) => index),
    );

    const fileRecords = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as GuardDecisionLogRecord);
    expect(fileRecords).toHaveLength(CALLS.length);
    assertChain(fileRecords);
    expect(fileRecords.map((record) => record.hash)).toEqual(
      appended.map((record) => record.hash),
    );

    expect(log.records()).toHaveLength(CALLS.length);
    expect(log.head()).toBe(appended[appended.length - 1]!.hash);
    expect(
      await log.verify({ keyResolver: trust().resolver() }),
    ).toMatchObject({
      valid: true,
      count: CALLS.length,
      head: appended[appended.length - 1]!.hash,
    });
    expect(
      verifyDecisionLogFile(path, { keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: true, count: CALLS.length });

    for (const [index, record] of appended.entries()) {
      expect(record.receipt).toBeDefined();
      expect(
        verifyGuardDecisionReceipt(record.receipt, {
          keyResolver: trust().resolver(),
          decision: decisions[index]!,
          module: "test-module",
        }),
      ).toMatchObject({ ok: true, reason: "ok", key_id: KEY_ID });
    }
  });

  it("serializes concurrent appends for a custom writer even with delayed writes", async () => {
    const guard = makeGuard();
    const lines: string[] = [];
    const log = createGuardDecisionLog({
      writer: async (line) => {
        const parsed = JSON.parse(line) as GuardDecisionLogRecord;
        // Yield an increasing number of ticks before recording the line; the
        // old unserialized append let later calls overtake earlier ones.
        await waitTicks((parsed.seq + 1) % 3);
        lines.push(line);
      },
      auditWriter: async () => {},
    });

    const appended = await Promise.all(
      CALLS.map((call) =>
        log.append({ decision: guard.check(call), call, module: "test-module" }),
      ),
    );

    expect(lines).toHaveLength(CALLS.length);
    const written = lines.map(
      (line) => JSON.parse(line) as GuardDecisionLogRecord,
    );
    assertChain(appended);
    assertChain(written);
    expect(written.map((record) => record.hash)).toEqual(
      appended.map((record) => record.hash),
    );
    expect(await log.verify()).toMatchObject({
      valid: true,
      count: CALLS.length,
    });
  });

  it("keeps the chain intact when one append in a concurrent batch fails to write", async () => {
    const guard = makeGuard();
    const lines: string[] = [];
    const log = createGuardDecisionLog({
      writer: async (line) => {
        if (line.includes('"module":"fail-module"')) {
          throw new Error("disk full");
        }
        lines.push(line);
      },
      auditWriter: async () => {},
    });
    const modules = ["ok", "ok", "fail-module", "ok", "ok"];
    const settled = await Promise.allSettled(
      modules.map((module) =>
        log.append({
          decision: guard.check(ALLOW_CALL),
          call: ALLOW_CALL,
          module,
        }),
      ),
    );

    const failures = settled.filter((result) => result.status === "rejected");
    expect(failures).toHaveLength(1);
    expect(String((failures[0] as PromiseRejectedResult).reason)).toContain(
      "disk full",
    );
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(4);

    const written = lines.map(
      (line) => JSON.parse(line) as GuardDecisionLogRecord,
    );
    expect(written).toHaveLength(4);
    assertChain(written);
    expect(log.records()).toHaveLength(4);
    expect(await log.verify()).toMatchObject({ valid: true, count: 4 });

    // The rejected append did not poison the queue: the next append continues
    // at the next seq and chains from the last written record.
    const next = await log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "ok",
    });
    expect(next.seq).toBe(4);
    expect(next.prevHash).toBe(written[3]!.hash);
    expect(log.records()).toHaveLength(5);
    expect(await log.verify()).toMatchObject({ valid: true, count: 5 });
  });

  it("writes no partial record when signing fails inside a concurrent batch", async () => {
    const guard = makeGuard();
    const path = join(makeTempDir(), "guard-decisions.jsonl");
    const log = createGuardDecisionLog({
      path,
      auditWriter: async () => {},
      receipts: {
        signer: { keyId: KEY_ID, privateKey },
        issuedAt: () => "2026-12-22T00:00:00.000Z",
        nonce: () => "nonce-111111111111",
      },
    });
    const modules = ["ok", "", "ok"];
    const settled = await Promise.allSettled(
      modules.map((module) =>
        log.append({
          decision: guard.check(ALLOW_CALL),
          call: ALLOW_CALL,
          module,
        }),
      ),
    );

    expect(settled.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
    ]);
    expect(String((settled[1] as PromiseRejectedResult).reason)).toContain(
      "module must be a non-empty string",
    );

    const records = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as GuardDecisionLogRecord);
    expect(records).toHaveLength(2);
    assertChain(records);
    expect(log.records()).toHaveLength(2);
    expect(await log.verify({ keyResolver: trust().resolver() })).toMatchObject({
      valid: true,
      count: 2,
    });

    const next = await log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "ok",
    });
    expect(next.seq).toBe(2);
    expect(next.prevHash).toBe(records[1]!.hash);
  });

  it("does not fork the chain across separate instances on the same path", async () => {
    const guard = makeGuard();
    const path = join(makeTempDir(), "guard-decisions.jsonl");
    const makeLog = () =>
      createGuardDecisionLog({
        path,
        auditWriter: async () => {},
        receipts: {
          signer: { keyId: KEY_ID, privateKey },
          issuedAt: () => "2026-12-22T00:00:00.000Z",
          nonce: () => "nonce-222222222222",
        },
      });
    const logA = makeLog();
    const logB = makeLog();
    // Constructed before any append, so its construction-time snapshot is
    // stale; it must reconcile with the file under the shared path lock.
    const logC = makeLog();

    const logs = [logA, logB, logA, logB, logB, logA];
    const decisions = CALLS.map((call) => guard.check(call));
    const appended = await Promise.all(
      logs.map((log, index) =>
        log.append({
          decision: decisions[index]!,
          call: CALLS[index]!,
          module: `instance-${index}`,
        }),
      ),
    );

    expect(appended).toHaveLength(CALLS.length);
    assertChain(appended);

    const fileRecords = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as GuardDecisionLogRecord);
    expect(fileRecords).toHaveLength(CALLS.length);
    assertChain(fileRecords);
    expect(
      verifyDecisionLogText(readFileSync(path, "utf8"), {
        keyResolver: trust().resolver(),
      }),
    ).toMatchObject({ valid: true, count: CALLS.length });
    expect(await logA.verify({ keyResolver: trust().resolver() })).toMatchObject({
      valid: true,
      count: CALLS.length,
    });
    expect(await logB.verify({ keyResolver: trust().resolver() })).toMatchObject({
      valid: true,
      count: CALLS.length,
    });

    for (const [index, record] of appended.entries()) {
      expect(
        verifyGuardDecisionReceipt(record.receipt, {
          keyResolver: trust().resolver(),
          decision: decisions[index]!,
          module: `instance-${index}`,
        }),
      ).toMatchObject({ ok: true, reason: "ok", key_id: KEY_ID });
    }

    const fromStaleInstance = await logC.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "instance-stale",
    });
    expect(fromStaleInstance.seq).toBe(CALLS.length);
    expect(fromStaleInstance.prevHash).toBe(appended[appended.length - 1]!.hash);
    expect(await logC.verify({ keyResolver: trust().resolver() })).toMatchObject({
      valid: true,
      count: CALLS.length + 1,
    });
  });
});
