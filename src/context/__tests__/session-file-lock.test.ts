/**
 * Cross-process append lock (audit row 127): the session writer queue
 * serializes appends inside one process; a lock file beside the session
 * orders two processes appending to the same file.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, SESSION_LOCK_STALE_MS, withSessionFileLock } from "../session.js";

describe("session file lock", () => {
  let tmpDir: string;
  let store: SessionStore;
  let sessionId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "session-lock-test-"));
    store = new SessionStore(tmpDir);
    sessionId = `lock-session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const entry = (text: string) => ({
    type: "message" as const,
    ts: "2026-01-01T00:00:00.000Z",
    message: { role: "user" as const, content: text },
  });

  it("waits for another process's lock before appending", async () => {
    const sess = await store.create(sessionId);
    const lockPath = `${sess.path}.lock`;
    writeFileSync(lockPath, "999999\n");
    const pending = sess.append(entry("locked-out"));
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(statSync(sess.path).size).toBe(0);
    } finally {
      rmSync(lockPath, { force: true });
    }
    await pending;
    expect(readFileSync(sess.path, "utf8")).toContain("locked-out");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("takes over a lock a dead process left behind", async () => {
    const sess = await store.create(sessionId);
    const lockPath = `${sess.path}.lock`;
    writeFileSync(lockPath, "999999\n");
    const staleAt = Date.now() / 1000 - SESSION_LOCK_STALE_MS / 1000 - 5;
    utimesSync(lockPath, staleAt, staleAt);
    await sess.append(entry("after-stale-lock"));
    expect(readFileSync(sess.path, "utf8")).toContain("after-stale-lock");
  });

  it("never lets two lock holders overlap", async () => {
    const path = join(tmpDir, "overlap.jsonl");
    let active = 0;
    let maxActive = 0;
    const finished: string[] = [];
    const hold = (name: string) =>
      withSessionFileLock(path, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        active -= 1;
        finished.push(name);
      });
    // Which holder wins the exclusive create is a race; the invariant is
    // that the two never run at once and both finish.
    await Promise.all([hold("a"), hold("b")]);
    expect(maxActive).toBe(1);
    expect(finished.sort()).toEqual(["a", "b"]);
  });
});
