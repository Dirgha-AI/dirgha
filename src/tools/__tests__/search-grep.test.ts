import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchGrepTool } from "../search-grep.js";
import type { ToolContext } from "../registry.js";

function ctx(cwd: string): ToolContext {
  return {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    sessionId: "sess-search-grep",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  } as ToolContext;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("search_grep path handling", () => {
  it("searches a single file passed as path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-grep-file-"));
    try {
      writeFileSync(join(dir, "target.ts"), "const alpha = 1;\nconst beta = 2;\n", "utf8");
      writeFileSync(join(dir, "other.ts"), "const alpha = 3;\n", "utf8");
      const result = await searchGrepTool.execute(
        { pattern: "alpha", path: "target.ts" },
        ctx(dir),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("const alpha = 1;");
      expect(result.content).not.toContain("other.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still searches a directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-grep-dir-"));
    try {
      writeFileSync(join(dir, "a.ts"), "needle here\n", "utf8");
      const result = await searchGrepTool.execute(
        { pattern: "needle", path: "." },
        ctx(dir),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("needle here");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("search_grep caps", () => {
  it("stops at the file, byte and time caps with partial notices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-grep-caps-"));
    try {
      for (const name of ["a.ts", "b.ts", "c.ts"]) {
        writeFileSync(join(dir, name), "needle here\n", "utf8");
      }
      const fileCap = await searchGrepTool.execute(
        { pattern: "needle", path: ".", fileLimit: 1 },
        ctx(dir),
      );
      expect(fileCap.data?.stopReason).toBe("files");
      expect(fileCap.content).toContain("file cap");

      writeFileSync(join(dir, "big.ts"), "needle here\n".repeat(500), "utf8");
      const byteCap = await searchGrepTool.execute(
        { pattern: "needle", path: ".", byteLimit: 100 },
        ctx(dir),
      );
      expect(byteCap.data?.stopReason).toBe("bytes");
      expect(byteCap.content).toContain("byte cap");

      vi.stubEnv("PATH", "");
      for (let i = 0; i < 300; i++) {
        writeFileSync(join(dir, `file-${i}.ts`), "no match in this file\n", "utf8");
      }
      const timeCap = await searchGrepTool.execute(
        { pattern: "absent-symbol", path: ".", timeLimitMs: 1 },
        ctx(dir),
      );
      expect(timeCap.data?.engine).toBe("node");
      expect(timeCap.data?.stopReason).toBe("time");
      expect(timeCap.content).toContain("time cap");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
