/**
 * Cross-process Guard decision-log appends: separate OS child processes writing
 * the same resolved log path serialize through the sidecar lock, producing one
 * valid hash chain with every record present and verifiable signed receipts.
 * Also covers stale-lock recovery, waiting on a fresh live lock, fail-closed
 * timeout, lock cleanup and token-checked release.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireGuardDecisionLogLock,
  createGuard,
  createGuardDecisionLog,
  GENESIS_HASH,
  guardDecisionLogLockPath,
  GuardDecisionLogLockError,
  GUARD_DECISION_LOG_LOCK_SCHEMA,
  GUARD_LOG_LOCK_STALE_MS,
  verifyDecisionLogFile,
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

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPERS = join(HERE, "helpers");
const REGISTER = join(HELPERS, "ts-source-register.mjs");
const CHILD = join(HELPERS, "guard-log-append-child.mjs");
const REPO_ROOT = resolve(HERE, "../../../..");

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-guard-xproc-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const KEY_ID = "guard-crossproc-test-2026";
const seed = Buffer.alloc(32, 0x6d);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

const ALLOW_CALL: GuardCall = {
  tool: "fs_read",
  action: "read",
  target: "src/index.ts",
};

function makeGuard() {
  return createGuard({
    cwd: makeTempDir("dirgha-guard-xproc-cwd-"),
    homeDir: makeTempDir("dirgha-guard-xproc-home-"),
    policyVersion: "crossproc.v1",
  });
}

function assertChain(records: Array<{ seq: number; prevHash: string; hash: string }>): void {
  expect(records.map((record) => record.seq)).toEqual(
    records.map((_, index) => index),
  );
  expect(records[0]?.prevHash).toBe(GENESIS_HASH);
  for (let i = 1; i < records.length; i++) {
    expect(records[i]!.prevHash).toBe(records[i - 1]!.hash);
  }
}

function readRecords(logPath: string): GuardDecisionLogRecord[] {
  const text = readFileSync(logPath, "utf8");
  if (text.trim() === "") return [];
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as GuardDecisionLogRecord);
}

interface ChildRecord {
  seq: number;
  prevHash: string;
  hash: string;
  module: string;
  callId?: string;
  receipt?: GuardDecisionLogRecord["receipt"];
}

interface ChildOutput {
  worker: number;
  records: ChildRecord[];
}

async function runWorker(
  logPath: string,
  workerIndex: number,
  count: number,
): Promise<ChildOutput> {
  const result = await execFileAsync(
    process.execPath,
    [
      "--import",
      REGISTER,
      CHILD,
      logPath,
      String(workerIndex),
      String(count),
    ],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: "1",
        GUARD_CROSSPROC_KEY_ID: KEY_ID,
        GUARD_CROSSPROC_SEED_B64: seed.toString("base64"),
      },
    },
  );
  const stdout = String(result.stdout);
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  expect(lines.length).toBeGreaterThan(0);
  return JSON.parse(lines[lines.length - 1]!) as ChildOutput;
}

function writeLockFile(
  logPath: string,
  owner: { pid: number; acquiredAtMs: number; token: string },
): string {
  const lockPath = guardDecisionLogLockPath(logPath);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(
    lockPath,
    `${JSON.stringify({
      schema: GUARD_DECISION_LOG_LOCK_SCHEMA,
      pid: owner.pid,
      acquiredAt: new Date(owner.acquiredAtMs).toISOString(),
      acquiredAtMs: owner.acquiredAtMs,
      token: owner.token,
    })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const when = new Date(owner.acquiredAtMs);
  utimesSync(lockPath, when, when);
  return lockPath;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

describe("Guard decision-log cross-process appends", () => {
  it("serializes appends from separate OS processes into one valid signed chain", async () => {
    const root = makeTempDir();
    const logDir = join(root, "log");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "guard-decisions.jsonl");
    const workerCount = 5;
    const perWorker = 4;
    const total = workerCount * perWorker;

    const outputs = await Promise.all(
      Array.from({ length: workerCount }, (_, worker) =>
        runWorker(logPath, worker, perWorker),
      ),
    );
    const returned = outputs.flatMap((output) => output.records);
    expect(outputs.map((output) => output.worker).sort((a, b) => a - b)).toEqual(
      Array.from({ length: workerCount }, (_, index) => index),
    );
    expect(returned).toHaveLength(total);

    const fileRecords = readRecords(logPath);
    expect(fileRecords).toHaveLength(total);
    assertChain(fileRecords);
    expect(fileRecords.map((record) => record.seq)).toEqual(
      Array.from({ length: total }, (_, index) => index),
    );

    const sortedReturned = [...returned].sort((a, b) => a.seq - b.seq);
    expect(sortedReturned.map((record) => record.hash)).toEqual(
      fileRecords.map((record) => record.hash),
    );
    expect(sortedReturned.map((record) => record.prevHash)).toEqual(
      fileRecords.map((record) => record.prevHash),
    );

    for (let worker = 0; worker < workerCount; worker++) {
      expect(
        fileRecords.filter((record) => record.module === `worker-${worker}`),
      ).toHaveLength(perWorker);
    }

    expect(
      verifyDecisionLogFile(logPath, { keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: true, count: total });

    for (const record of fileRecords) {
      expect(record.receipt).toBeDefined();
      expect(
        verifyGuardDecisionReceipt(record.receipt!, {
          keyResolver: trust().resolver(),
        }),
      ).toMatchObject({ ok: true, reason: "ok", key_id: KEY_ID });
    }

    // No lock or tombstone sidecars are left behind.
    expect(readdirSync(logDir)).toEqual(["guard-decisions.jsonl"]);
  }, 60_000);

  it("recovers a stale lock whose owner PID is dead", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const lockPath = writeLockFile(logPath, {
      pid: 2_147_483_647,
      acquiredAtMs: Date.now(),
      token: "dead-owner",
    });
    const guard = makeGuard();
    const log = createGuardDecisionLog({
      path: logPath,
      auditWriter: async () => {},
    });

    const record = await log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "dead-pid",
    });
    expect(record.seq).toBe(0);
    expect(record.prevHash).toBe(GENESIS_HASH);
    expect(existsSync(lockPath)).toBe(false);
    expect(await log.verify()).toMatchObject({ valid: true, count: 1 });
  });

  it("recovers a stale lock by age even when its owner PID is alive", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const oldMs = Date.now() - GUARD_LOG_LOCK_STALE_MS - 5_000;
    const lockPath = writeLockFile(logPath, {
      pid: process.pid,
      acquiredAtMs: oldMs,
      token: "old-live-owner",
    });
    const guard = makeGuard();
    const log = createGuardDecisionLog({
      path: logPath,
      auditWriter: async () => {},
    });

    const record = await log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "stale-age",
    });
    expect(record.seq).toBe(0);
    expect(existsSync(lockPath)).toBe(false);
    expect(await log.verify()).toMatchObject({ valid: true, count: 1 });
  });

  it("waits for a fresh live lock and succeeds once it is released", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const lockPath = writeLockFile(logPath, {
      pid: process.pid,
      acquiredAtMs: Date.now(),
      token: "other-live-owner",
    });
    const guard = makeGuard();
    const log = createGuardDecisionLog({
      path: logPath,
      auditWriter: async () => {},
      lock: { timeoutMs: 5_000, retryMinMs: 5, retryMaxMs: 10 },
    });

    const pending = log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "waits",
    });
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await delay(120);
    expect(settled).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toContain("other-live-owner");

    unlinkSync(lockPath);
    const record = await pending;
    expect(record.seq).toBe(0);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("fails closed with a named timeout error and writes nothing", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const lockPath = writeLockFile(logPath, {
      pid: process.pid,
      acquiredAtMs: Date.now(),
      token: "live-owner",
    });
    const original = readFileSync(lockPath, "utf8");
    const guard = makeGuard();
    const log = createGuardDecisionLog({
      path: logPath,
      auditWriter: async () => {},
      lock: { timeoutMs: 120, retryMinMs: 5, retryMaxMs: 10 },
    });

    const err = await log
      .append({
        decision: guard.check(ALLOW_CALL),
        call: ALLOW_CALL,
        module: "timeout",
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(err).toBeInstanceOf(GuardDecisionLogLockError);
    expect((err as GuardDecisionLogLockError).code).toBe(
      "guard_decision_log_lock_timeout",
    );
    expect(String(err)).toContain("guard_decision_log_lock_timeout:");
    expect(existsSync(logPath)).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe(original);
    unlinkSync(lockPath);

    const record = await log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "after-timeout",
    });
    expect(record.seq).toBe(0);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("removes the lock after success and after a signing failure without poisoning later appends", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const lockPath = guardDecisionLogLockPath(logPath);
    const guard = makeGuard();
    const log = createGuardDecisionLog({
      path: logPath,
      auditWriter: async () => {},
      receipts: { signer: { keyId: KEY_ID, privateKey } },
    });

    const first = await log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "ok",
    });
    expect(first.seq).toBe(0);
    expect(existsSync(lockPath)).toBe(false);

    await expect(
      log.append({
        decision: guard.check(ALLOW_CALL),
        call: ALLOW_CALL,
        module: "",
      }),
    ).rejects.toThrow(/module must be a non-empty string/);
    expect(existsSync(lockPath)).toBe(false);
    expect(readRecords(logPath)).toHaveLength(1);

    const second = await log.append({
      decision: guard.check(ALLOW_CALL),
      call: ALLOW_CALL,
      module: "ok",
    });
    expect(second.seq).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
    expect(
      await log.verify({ keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: true, count: 2 });
  });

  it("releases only a lock carrying its own token", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const handle = await acquireGuardDecisionLogLock(logPath);
    expect(existsSync(handle.lockPath)).toBe(true);
    expect(readFileSync(handle.lockPath, "utf8")).toContain(handle.token);

    // Simulate the lock being replaced by another owner before release.
    writeLockFile(logPath, {
      pid: process.pid,
      acquiredAtMs: Date.now(),
      token: "other-owner",
    });
    await handle.release();
    expect(existsSync(handle.lockPath)).toBe(true);
    expect(readFileSync(handle.lockPath, "utf8")).toContain("other-owner");
    unlinkSync(handle.lockPath);

    const secondHandle = await acquireGuardDecisionLogLock(logPath);
    expect(existsSync(secondHandle.lockPath)).toBe(true);
    await secondHandle.release();
    expect(existsSync(secondHandle.lockPath)).toBe(false);
  });
});
