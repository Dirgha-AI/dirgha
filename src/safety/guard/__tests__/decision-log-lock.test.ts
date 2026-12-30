import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GUARD_DECISION_LOG_LOCK_SCHEMA,
  GuardDecisionLogLockError,
  acquireGuardDecisionLogLock,
  guardDecisionLogLockPath,
  parseGuardDecisionLogLockOwner,
} from "../decision-log-lock.js";

const dirs: string[] = [];

async function tempLogPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-guard-lock-"));
  dirs.push(dir);
  return join(dir, "decision-log.jsonl");
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("guardDecisionLogLockPath", () => {
  it("resolves the log path and appends the lock suffix", () => {
    const path = guardDecisionLogLockPath("relative/log.jsonl");
    expect(path.endsWith("relative/log.jsonl.lock")).toBe(true);
    expect(path.startsWith("/")).toBe(true);
  });
});

describe("parseGuardDecisionLogLockOwner", () => {
  it("parses a v1 JSON lock payload", () => {
    const owner = parseGuardDecisionLogLockOwner(
      JSON.stringify({ schema: GUARD_DECISION_LOG_LOCK_SCHEMA, pid: 123, token: "abc" }),
    );
    expect(owner).toMatchObject({ schema: GUARD_DECISION_LOG_LOCK_SCHEMA, pid: 123, token: "abc" });
  });

  it("falls back to a plain PID and rejects blank or malformed payloads", () => {
    expect(parseGuardDecisionLogLockOwner("4321\n")).toEqual({ pid: 4321 });
    expect(parseGuardDecisionLogLockOwner("")).toBeUndefined();
    expect(parseGuardDecisionLogLockOwner("not json or pid")).toBeUndefined();
    expect(parseGuardDecisionLogLockOwner(JSON.stringify({ pid: -1 }))).toEqual({});
  });
});

describe("acquireGuardDecisionLogLock", () => {
  it("creates an exclusive lock file with a token and releases it", async () => {
    const logPath = await tempLogPath();
    const handle = await acquireGuardDecisionLogLock(logPath);
    expect(handle.lockPath).toBe(guardDecisionLogLockPath(logPath));

    const locked = JSON.parse(await readFile(handle.lockPath, "utf8")) as {
      schema: string;
      pid: number;
      token: string;
    };
    expect(locked.schema).toBe(GUARD_DECISION_LOG_LOCK_SCHEMA);
    expect(locked.pid).toBe(process.pid);
    expect(locked.token).toBe(handle.token);

    await handle.release();
    await expect(stat(handle.lockPath)).rejects.toThrow();
    // Releasing twice is a no-op.
    await handle.release();
  });

  it("fails closed with a timeout when another live process holds the lock", async () => {
    const logPath = await tempLogPath();
    const handle = await acquireGuardDecisionLogLock(logPath, {
      timeoutMs: 30,
      retryMinMs: 5,
      retryMaxMs: 10,
    });
    try {
      await expect(
        acquireGuardDecisionLogLock(logPath, {
          timeoutMs: 40,
          retryMinMs: 5,
          retryMaxMs: 10,
          isPidAlive: () => true,
        }),
      ).rejects.toMatchObject({
        name: "GuardDecisionLogLockError",
        code: "guard_decision_log_lock_timeout",
      });
    } finally {
      await handle.release();
    }
  });

  it("reclaims a stale lock whose owner PID is dead", async () => {
    const logPath = await tempLogPath();
    const lockPath = guardDecisionLogLockPath(logPath);
    await writeFile(
      lockPath,
      JSON.stringify({ schema: GUARD_DECISION_LOG_LOCK_SCHEMA, pid: 999999, token: "stale" }),
      "utf8",
    );
    const handle = await acquireGuardDecisionLogLock(logPath, {
      timeoutMs: 200,
      retryMinMs: 5,
      isPidAlive: () => false,
    });
    const owner = JSON.parse(await readFile(handle.lockPath, "utf8")) as { token: string };
    expect(owner.token).toBe(handle.token);
    expect(owner.token).not.toBe("stale");
    await handle.release();
  });

  it("does not release a lock that another process now owns", async () => {
    const logPath = await tempLogPath();
    const handle = await acquireGuardDecisionLogLock(logPath);
    await writeFile(handle.lockPath, JSON.stringify({ token: "someone-else" }), "utf8");
    await handle.release();
    await expect(stat(handle.lockPath)).resolves.toBeTruthy();
    await rm(handle.lockPath, { force: true });
  });

  it("exposes the error class code on construction", () => {
    const error = new GuardDecisionLogLockError(
      "guard_decision_log_lock_failed",
      "boom",
      { lockPath: "/tmp/x.lock" },
    );
    expect(error.name).toBe("GuardDecisionLogLockError");
    expect(error.code).toBe("guard_decision_log_lock_failed");
    expect(error.message).toContain("guard_decision_log_lock_failed: boom");
  });
});
