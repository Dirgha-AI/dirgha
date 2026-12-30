import { describe, expect, it } from "vitest";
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
