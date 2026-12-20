import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionStore,
  formatSessionPicker,
} from "../session.js";
import { cloneSession, forkSession, renameSessionTitle } from "../session-fork.js";

describe("crash-safe JSONL session log", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "session-crash-"));
    store = new SessionStore(join(root, "sessions"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("tolerates a truncated last line and resumes appending cleanly", async () => {
    const session = await store.create("crash-mid-turn");
    await session.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "user", content: "start the task" },
    });
    await session.append({
      type: "message",
      ts: "2026-12-19T00:00:02.000Z",
      message: { role: "assistant", content: "working on it" },
    });

    // Simulate SIGKILL mid-write: a partial JSON object without a newline.
    appendFileSync(
      session.path,
      '{"type":"message","ts":"2026-12-19T00:00:03.000Z","message":{"role":"assistant","content":"TRUNC',
      "utf8",
    );

    const reopened = await store.open("crash-mid-turn");
    expect(reopened).toBeDefined();
    const before = await reopened!.messages();
    expect(before.map((m) => m.content)).toEqual(["start the task", "working on it"]);

    // Resume: append a new user turn. The writer repairs the missing newline
    // so the new entry is not glued onto the truncated fragment.
    await reopened!.append({
      type: "message",
      ts: "2026-12-19T00:00:04.000Z",
      message: { role: "user", content: "continue after crash" },
    });
    await reopened!.append({
      type: "message",
      ts: "2026-12-19T00:00:05.000Z",
      message: { role: "assistant", content: "resumed cleanly" },
    });

    const raw = readFileSync(reopened!.path, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const lines = raw.split("\n").filter(Boolean);
    expect(lines.length).toBe(5); // 2 valid + 1 truncated + 2 new valid
    const last = JSON.parse(lines[lines.length - 1]!);
    expect(last.message.content).toBe("resumed cleanly");

    const after = await store.open("crash-mid-turn");
    expect((await after!.messages()).map((m) => m.content)).toEqual([
      "start the task",
      "working on it",
      "continue after crash",
      "resumed cleanly",
    ]);
    expect(statSync(reopened!.path).size).toBeGreaterThan(0);
  });

  it("repairs a log that ends without a trailing newline even when empty-ish", async () => {
    const session = await store.create("crash-empty-tail");
    appendFileSync(session.path, '{"type":"usage"', "utf8");
    const reopened = await store.open("crash-empty-tail");
    await reopened!.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "user", content: "hello" },
    });
    const msgs = await (await store.open("crash-empty-tail"))!.messages();
    expect(msgs.map((m) => m.content)).toEqual(["hello"]);
  });
});

describe("session fork / clone / naming", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "session-fork-"));
    store = new SessionStore(join(root, "sessions"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("fork keeps the parent log byte-identical and links the child", async () => {
    const parent = await store.create("parent-1");
    await parent.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "user", content: "parent prompt" },
    });
    await parent.append({
      type: "message",
      ts: "2026-12-19T00:00:02.000Z",
      message: { role: "assistant", content: "parent answer" },
    });
    await renameSessionTitle(parent, "parent session");
    const parentBytes = readFileSync(parent.path);

    const fork = await forkSession({
      store,
      parentId: parent.id,
      name: "child branch",
      newId: "child-1",
    });
    expect(fork.id).toBe("child-1");
    expect(fork.mode).toBe("fork");
    expect(readFileSync(parent.path).equals(parentBytes)).toBe(true);

    const childMsgs = await fork.session.messages();
    expect(childMsgs.map((m) => m.content)).toEqual(["parent prompt", "parent answer"]);
    const childEntries = await fork.session.replayAll();
    expect(childEntries.some((e) => e.type === "branch" && e.parentId === "parent-1" && e.name === "child branch")).toBe(true);
    expect(childEntries.some((e) => e.type === "title" && e.title === "child branch")).toBe(true);

    // Continuing the child must never touch the parent.
    await fork.session.append({
      type: "message",
      ts: "2026-12-19T00:00:03.000Z",
      message: { role: "user", content: "child only" },
    });
    expect(readFileSync(parent.path).equals(parentBytes)).toBe(true);
    expect((await parent.messages()).map((m) => m.content)).toEqual(["parent prompt", "parent answer"]);
    expect((await fork.session.messages()).map((m) => m.content)).toContain("child only");
  });

  it("clone copies the transcript without a parent link and keeps parent intact", async () => {
    const parent = await store.create("parent-2");
    await parent.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "user", content: "copy me" },
    });
    await renameSessionTitle(parent, "original");
    const parentBytes = readFileSync(parent.path);

    const clone = await cloneSession({
      store,
      parentId: parent.id,
      name: "copy of original",
      newId: "clone-1",
    });
    expect(readFileSync(parent.path).equals(parentBytes)).toBe(true);
    const entries = await clone.session.replayAll();
    expect(entries.some((e) => e.type === "branch")).toBe(false);
    expect(entries.some((e) => e.type === "title" && e.title === "copy of original")).toBe(true);
    expect((await clone.session.messages()).map((m) => m.content)).toEqual(["copy me"]);
  });

  it("lists sessions in the picker with name, id and updated timestamp", async () => {
    const a = await store.create("sess-a");
    await a.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "user", content: "hi" },
    });
    await renameSessionTitle(a, "Alpha work");
    const summaries = await store.listSummaries();
    expect(summaries[0]).toMatchObject({ id: "sess-a", title: "Alpha work", messageCount: 1 });
    const picker = formatSessionPicker(summaries);
    expect(picker).toContain("Alpha work");
    expect(picker).toContain("[sess-a]");
    expect(picker).toMatch(/2026-|2025-|20\d\d-\d\d-\d\d \d\d:\d\d/);
  });
});
