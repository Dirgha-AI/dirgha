import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteSessionLog } from "../session.js";

describe("atomicWriteSessionLog", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "session-atomic-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("leaves no temporary sibling when the rename fails", async () => {
    // A non-empty directory at the destination makes the final rename fail.
    const target = join(dir, "session.jsonl");
    await mkdir(target);
    await writeFile(join(target, "keep"), "x");

    await expect(atomicWriteSessionLog(target, [])).rejects.toThrow();

    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("leaves no temporary sibling when the entries cannot be serialised", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(
      atomicWriteSessionLog(join(dir, "session.jsonl"), [circular as never]),
    ).rejects.toThrow();

    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("still replaces the destination atomically on success", async () => {
    const target = join(dir, "session.jsonl");
    await atomicWriteSessionLog(target, [
      { type: "message", ts: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hi" } },
    ]);

    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(await readdir(dir)).toContain("session.jsonl");
  });
});
