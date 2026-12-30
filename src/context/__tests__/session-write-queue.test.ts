/**
 * Serialized session writer (SANC-640 D2).
 *
 * Concurrent appends must land in call order, as whole JSONL lines, without
 * one fsync per message and without losing a crash-repair newline.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../session.js";

describe("session writer queue", () => {
  let tmpDir: string;
  let store: SessionStore;
  let sessionId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "session-queue-test-"));
    store = new SessionStore(tmpDir);
    sessionId = `queue-session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("replays 50 concurrent appends in exact call order", async () => {
    const sess = await store.create(sessionId);
    await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        sess.append({
          type: "message",
          ts: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
          message: { role: "user", content: `msg-${index}` },
        }),
      ),
    );
    const entries = await sess.replayAllTrusted();
    const messages = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: { content: string } }).message.content);
    expect(messages).toEqual(Array.from({ length: 50 }, (_, i) => `msg-${i}`));
  });

  it("never interleaves lines when large concurrent appends race", async () => {
    const sess = await store.create(sessionId);
    const payload = "x".repeat(4096);
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        sess.append({
          type: "message",
          ts: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
          message: { role: "user", content: `${index}:${payload}` },
        }),
      ),
    );
    const raw = readFileSync(sess.path, "utf8");
    const lines = raw.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(40);
    const parsed = lines.map((line) => JSON.parse(line) as { message: { content: string } });
    parsed.forEach((entry, index) => {
      expect(entry.message.content.startsWith(`${index}:`)).toBe(true);
      expect(entry.message.content).toHaveLength(`${index}:`.length + 4096);
    });
  });

  it("repairs a truncated tail once before appending", async () => {
    const sess = await store.create(sessionId);
    appendFileSync(sess.path, '{"type":"message","ts":"2026-01-01T00:00:00.000Z","mess');
    await sess.append({
      type: "message",
      ts: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "after-crash" },
    });
    const entries = await sess.replayAllTrusted();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: "message",
      message: { role: "user", content: "after-crash" },
    });
  });
});
