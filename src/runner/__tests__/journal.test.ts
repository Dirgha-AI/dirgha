/**
 * Journal + store conformance: monotonic sequence, durable append, torn
 * tail tolerance, corruption fails closed, and the same contract on the
 * memory and file stores.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunnerJournalError } from "../iface.js";
import {
  FileJournalStore,
  Journal,
  MemoryJournalStore,
  validateJournal,
  type JournalRecord,
  type JournalStore,
} from "../journal.js";

const RUN_ID = "run_test_1";
const tmpDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-journal-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function record(seq: number, eventSeq = seq, type = "run.checkpoint"): JournalRecord {
  return {
    seq,
    eventSeq,
    type,
    at: new Date(1_700_000_000_000 + seq).toISOString(),
    attempt: 1,
    data: { runId: RUN_ID },
  };
}

const stores: { name: string; make: () => JournalStore }[] = [
  { name: "memory", make: () => new MemoryJournalStore() },
  { name: "file", make: () => new FileJournalStore({ dir: tempDir() }) },
];

describe.each(stores)("JournalStore conformance: $name", ({ make }) => {
  it("append → read → list → remove round-trips records", async () => {
    const store = make();
    await store.append(RUN_ID, [record(1), record(2)]);
    await expect(store.read(RUN_ID)).resolves.toEqual([record(1), record(2)]);
    await expect(store.list()).resolves.toEqual([RUN_ID]);
    await store.remove(RUN_ID);
    await expect(store.read(RUN_ID)).resolves.toBeNull();
    await expect(store.list()).resolves.toEqual([]);
  });

  it("unknown run reads null and remove is idempotent", async () => {
    const store = make();
    await expect(store.read("run_missing")).resolves.toBeNull();
    await expect(store.remove("run_missing")).resolves.toBeUndefined();
  });

  it("Journal validates seq continuity across appends", async () => {
    const store = make();
    const journal = Journal.empty(RUN_ID, store);
    const first = await journal.append({ type: "run.submitted", data: { a: 1 } });
    const second = await journal.append({ type: "run.started", data: { a: 2 } });
    expect([first.seq, second.seq]).toEqual([1, 2]);
    expect(second.eventSeq).toBe(first.eventSeq + 1);

    const reloaded = await Journal.load(RUN_ID, store);
    expect(reloaded?.all.map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it("Journal refuses a non-monotonic eventSeq", async () => {
    const store = make();
    const journal = Journal.empty(RUN_ID, store);
    await journal.append({ type: "run.submitted" });
    await expect(
      journal.append({ type: "run.started", eventSeq: 1 }),
    ).rejects.toBeInstanceOf(RunnerJournalError);
  });
});

describe("journal validation", () => {
  it("rejects a sequence gap", () => {
    expect(() => validateJournal(RUN_ID, [record(1), record(3)])).toThrow(
      /expected seq 2/,
    );
  });

  it("rejects a duplicate seq", () => {
    expect(() => validateJournal(RUN_ID, [record(1), record(1)])).toThrow(
      RunnerJournalError,
    );
  });

  it("rejects a non-increasing eventSeq", () => {
    expect(() =>
      validateJournal(RUN_ID, [record(1, 5), record(2, 5)]),
    ).toThrow(/eventSeq/);
  });

  it("rejects a record with no type", () => {
    expect(() =>
      validateJournal(RUN_ID, [{ ...record(1), type: "" }]),
    ).toThrow(/no type/);
  });
});

describe("FileJournalStore durability", () => {
  it("fsyncs every append through the injectable sync hook", async () => {
    const dir = tempDir();
    const sync = vi.fn();
    const store = new FileJournalStore({ dir, sync });
    const journal = Journal.empty(RUN_ID, store);
    await journal.append({ type: "run.submitted" });
    await journal.append({ type: "run.checkpoint", data: { step: 1 } });
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync.mock.calls[0][0]).toBeTypeOf("number");
  });

  it("a second store instance reads what the first appended", async () => {
    const dir = tempDir();
    const writer = new FileJournalStore({ dir });
    await Journal.empty(RUN_ID, writer).append({ type: "run.submitted" });
    const reader = new FileJournalStore({ dir });
    const loaded = await Journal.load(RUN_ID, reader);
    expect(loaded?.all).toHaveLength(1);
  });

  it("tolerates a torn trailing line left by a crash", async () => {
    const dir = tempDir();
    const store = new FileJournalStore({ dir });
    await Journal.empty(RUN_ID, store).append({ type: "run.submitted" });
    const file = join(dir, `${RUN_ID}.jsonl`);
    writeFileSync(file, readFileSync(file, "utf8") + '{"seq":2,"eventSeq":2,"ty');
    const loaded = await Journal.load(RUN_ID, store);
    expect(loaded?.all.map((entry) => entry.seq)).toEqual([1]);
  });

  it("fails closed on corruption before the tail", async () => {
    const dir = tempDir();
    const store = new FileJournalStore({ dir });
    const file = join(dir, `${RUN_ID}.jsonl`);
    writeFileSync(
      file,
      "not json\n" + JSON.stringify(record(2)) + "\n",
    );
    await expect(Journal.load(RUN_ID, store)).rejects.toBeInstanceOf(
      RunnerJournalError,
    );
  });

  it("refuses run ids that could escape the store directory", async () => {
    const store = new FileJournalStore({ dir: tempDir() });
    await expect(store.read("../../etc/passwd")).rejects.toBeInstanceOf(
      RunnerJournalError,
    );
  });
});
