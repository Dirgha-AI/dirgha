/**
 * fs_write creates missing parent directories by default (matching its
 * documented contract and the way coding agents write files into new
 * directories such as `test/`), while `createDirs: false` keeps the strict
 * behaviour.
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fsWriteTool } from "../fs-write.js";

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

describe("fs_write parent directories", () => {
  it("creates missing parent directories by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-fs-write-"));
    try {
      const result = await fsWriteTool.execute(
        { path: "test/api.test.mjs", content: "export {};\n" },
        ctx(dir),
      );
      expect(result.isError).toBe(false);
      expect(existsSync(join(dir, "test", "api.test.mjs"))).toBe(true);
      expect(readFileSync(join(dir, "test", "api.test.mjs"), "utf8")).toBe(
        "export {};\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honours createDirs: false by failing when the parent is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-fs-write-"));
    try {
      await expect(
        fsWriteTool.execute(
          { path: "missing/file.txt", content: "x", createDirs: false },
          ctx(dir),
        ),
      ).rejects.toThrow(/ENOENT/);
      expect(existsSync(join(dir, "missing"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
