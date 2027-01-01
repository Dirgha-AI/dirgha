import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fsReadTool } from "../fs-read.js";

function ctx(cwd: string) {
  return {
    cwd,
    env: {},
    sessionId: "s",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off" as const,
  };
}

describe("fs_read on a directory", () => {
  it("lists directory entries instead of failing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-fs-read-"));
    try {
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "a.txt"), "hello");
      writeFileSync(join(dir, ".hidden"), "secret");

      const result = await fsReadTool.execute({ path: "." }, ctx(dir));
      expect(result.isError).toBe(false);
      expect(result.content).toContain("dir   sub/");
      expect(result.content).toContain("file  a.txt\t5");
      expect(result.content).not.toContain(".hidden");
      expect(result.data).toEqual({ lines: 2, truncated: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an empty directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-fs-read-"));
    try {
      const result = await fsReadTool.execute({ path: "." }, ctx(dir));
      expect(result.isError).toBe(false);
      expect(result.content).toBe("(empty directory)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still reads regular files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-fs-read-"));
    try {
      writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
      const result = await fsReadTool.execute({ path: "a.txt" }, ctx(dir));
      expect(result.isError).toBe(false);
      expect(result.content).toContain("one");
      expect(result.content).toContain("two");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
