import { describe, expect, it } from "vitest";
import {
  ProjectMemoryError,
  ProjectMemoryStore,
  PROJECT_MEMORY_PATH,
} from "../project-memory.js";
import { MemoryProjectFs } from "./helpers.js";

const fixedNow = () => "2026-12-20T00:00:00.000Z";

describe("project memory", () => {
  it("appends, truncates long text, and defaults scope to **", async () => {
    const fs = new MemoryProjectFs();
    const store = new ProjectMemoryStore(fs, {
      maxTextChars: 10,
      now: fixedNow,
    });
    const entry = await store.append({ text: "  abcdefghijklmnop  " });
    expect(entry).toEqual({
      id: "mem-1",
      text: "abcdefghij",
      paths: ["**"],
      tags: [],
      createdAt: "2026-12-20T00:00:00.000Z",
    });
    expect(fs.files.get(PROJECT_MEMORY_PATH)).toBe(`${JSON.stringify(entry)}\n`);
  });

  it("evicts oldest entries when maxEntries is exceeded", async () => {
    const fs = new MemoryProjectFs();
    const store = new ProjectMemoryStore(fs, {
      maxEntries: 3,
      now: fixedNow,
    });
    for (const text of ["one", "two", "three", "four"]) {
      await store.append({ text });
    }
    const all = await store.read();
    expect(all.map((e) => e.text)).toEqual(["two", "three", "four"]);
    expect(all.map((e) => e.id)).toEqual(["mem-2", "mem-3", "mem-4"]);
    const limited = await store.read({ limit: 2 });
    expect(limited.map((e) => e.text)).toEqual(["three", "four"]);
    expect(await store.read({ limit: 0 })).toEqual([]);
  });

  it("filters reads by path glob scope", async () => {
    const fs = new MemoryProjectFs();
    const store = new ProjectMemoryStore(fs, { now: fixedNow });
    await store.append({ text: "global note" });
    await store.append({ text: "src note", paths: ["src/**"], tags: ["ts"] });
    await store.append({ text: "docs note", paths: ["./docs/**"] });

    expect((await store.read({ path: "src/app.ts" })).map((e) => e.text)).toEqual([
      "global note",
      "src note",
    ]);
    expect((await store.read({ path: "docs/guide.md" })).map((e) => e.text)).toEqual([
      "global note",
      "docs note",
    ]);
    expect((await store.read({ path: "other/file.txt" })).map((e) => e.text)).toEqual([
      "global note",
    ]);
  });

  it("bounds total serialized bytes and rejects oversized entries", async () => {
    const fs = new MemoryProjectFs();
    const store = new ProjectMemoryStore(fs, {
      maxEntries: 50,
      maxTextChars: 100,
      maxBytes: 300,
      now: fixedNow,
    });
    for (let i = 0; i < 10; i++) {
      await store.append({ text: `entry-${i}-${"x".repeat(60)}` });
    }
    const serialized = fs.files.get(PROJECT_MEMORY_PATH) ?? "";
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(300);
    const entries = await store.read();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.length).toBeLessThan(10);
    expect(entries[entries.length - 1].text).toContain("entry-9");

    const tiny = new ProjectMemoryStore(new MemoryProjectFs(), {
      maxBytes: 20,
      now: fixedNow,
    });
    await expect(tiny.append({ text: "too long for budget" })).rejects.toThrow(
      ProjectMemoryError,
    );
  });

  it("fails closed on empty text, duplicate ids, bad limits, and corrupt lines", async () => {
    const fs = new MemoryProjectFs();
    const store = new ProjectMemoryStore(fs, { now: fixedNow });
    await expect(store.append({ text: "   " })).rejects.toThrow(
      /must not be empty/,
    );
    await store.append({ text: "first", id: "fixed" });
    await expect(store.append({ text: "second", id: "fixed" })).rejects.toThrow(
      /duplicate project memory id/,
    );
    await expect(store.read({ limit: -1 })).rejects.toThrow(/non-negative/);

    const corrupt = new ProjectMemoryStore(
      new MemoryProjectFs().seed(PROJECT_MEMORY_PATH, "{broken\n"),
      { now: fixedNow },
    );
    await expect(corrupt.read()).rejects.toThrow(
      /corrupt project memory entry at line 1/,
    );

    expect(
      () => new ProjectMemoryStore(fs, { maxEntries: 0 }),
    ).toThrow(/positive integer/);
  });

  it("clears the store", async () => {
    const fs = new MemoryProjectFs();
    const store = new ProjectMemoryStore(fs, { now: fixedNow });
    await store.append({ text: "remember" });
    await store.clear();
    expect(await store.read()).toEqual([]);
    expect(fs.files.get(PROJECT_MEMORY_PATH)).toBe("");
  });
});
