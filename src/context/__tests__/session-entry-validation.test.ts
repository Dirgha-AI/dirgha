/**
 * Runtime validation of SessionEntry shapes at the JSON.parse boundary.
 *
 * A JSONL session file is untrusted input on read: hand-written or legacy
 * records with a missing or non-finite `ts` or a malformed payload must be
 * rejected instead of flowing through a cast `SessionEntry`.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionStore,
  isValidSessionEntry,
  parseSessionEntries,
  parseSessionEntry,
  streamJsonl,
  type SessionEntry,
} from "../session.js";

const TS = "2027-01-01T00:00:00.000Z";

const validEntries: SessionEntry[] = [
  { type: "message", ts: TS, message: { role: "user", content: "hello" } },
  { type: "usage", ts: TS, usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0, costUsd: 0 } },
  { type: "model_change", ts: TS, from: "a", to: "b" },
  { type: "compaction", ts: TS, keptFrom: TS, summary: "s" },
  { type: "branch", ts: TS, parentId: "p", name: "n" },
  { type: "title", ts: TS, title: "t" },
  { type: "checkpoint", ts: TS, checkpointId: "c", turn: 1, cwd: "/w" },
  { type: "system", ts: TS, event: "note" },
];

const malformed: unknown[] = [
  null,
  "message",
  [],
  {},
  { type: "unknown", ts: TS },
  { type: "message", message: { role: "user", content: "no ts" } },
  { type: "message", ts: "not-a-date", message: { role: "user", content: "bad ts" } },
  { type: "message", ts: TS },
  { type: "usage", ts: TS, usage: { inputTokens: 1 } },
  { type: "title", ts: TS },
  { type: "checkpoint", ts: TS, checkpointId: "c", turn: 1 },
  { type: "system", ts: TS },
];

describe("SessionEntry runtime validation", () => {
  it("accepts every valid entry variant", () => {
    for (const entry of validEntries) {
      expect(isValidSessionEntry(entry), JSON.stringify(entry)).toBe(true);
    }
  });

  it("rejects malformed entries", () => {
    for (const entry of malformed) {
      expect(isValidSessionEntry(entry), JSON.stringify(entry)).toBe(false);
    }
  });

  it("parseSessionEntry returns null for invalid JSON and malformed entries", () => {
    expect(parseSessionEntry("{not json")).toBeNull();
    expect(parseSessionEntry(JSON.stringify(malformed[5]))).toBeNull();
    expect(parseSessionEntry(JSON.stringify(validEntries[0]))).toEqual(validEntries[0]);
  });

  it("parseSessionEntries skips malformed lines and keeps valid ones", () => {
    const content = [
      JSON.stringify(validEntries[0]),
      JSON.stringify(malformed[5]),
      "{truncated",
      JSON.stringify(validEntries[5]),
    ].join("\n");
    expect(parseSessionEntries(content)).toEqual([validEntries[0], validEntries[5]]);
  });
});

describe("malformed JSONL records in session reads", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "session-entry-validation-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("replayTrusted skips malformed entries", async () => {
    const id = "session-entry-validation";
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(
      path,
      [
        JSON.stringify(validEntries[0]),
        JSON.stringify(malformed[5]),
        JSON.stringify({ type: "usage", ts: TS, usage: { inputTokens: 1 } }),
        "{truncated",
        JSON.stringify(validEntries[5]),
      ].join("\n") + "\n",
      "utf8",
    );
    const store = new SessionStore(dir);
    const session = await store.open(id);
    expect(session).toBeDefined();
    const replayed: SessionEntry[] = [];
    for await (const entry of session!.replayTrusted()) replayed.push(entry);
    expect(replayed).toEqual([validEntries[0], validEntries[5]]);
  });

  it("streamJsonl only delivers valid entries", async () => {
    const path = join(dir, "mixed.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify(validEntries[0]),
        JSON.stringify(malformed[5]),
        JSON.stringify(validEntries[6]),
      ].join("\n"),
      "utf8",
    );
    const seen: SessionEntry[] = [];
    await streamJsonl(path, (entry) => seen.push(entry));
    expect(seen).toEqual([validEntries[0], validEntries[6]]);
  });
});
