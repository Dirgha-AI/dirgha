import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRunAttachments, withAttachments } from "../run-attachments.js";
import { RUN_EXIT_USAGE } from "../headless-run.js";
import { runSubcommand } from "../subcommands/run.js";

function makeDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "run-files-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

afterEach(() => vi.restoreAllMocks());

describe("dirgha run --file attachments (F-04)", () => {
  it("reads files relative to the run cwd and builds <file> blocks", () => {
    const { dir, cleanup } = makeDir();
    try {
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n", "utf8");
      writeFileSync(join(dir, "notes.txt"), "hello", "utf8");
      const loaded = loadRunAttachments(["src/a.ts", "notes.txt"], dir);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      expect(loaded.files.map((f) => f.path)).toEqual(["src/a.ts", "notes.txt"]);
      expect(loaded.prefix).toBe(
        '<file path="src/a.ts">\nexport const a = 1;\n</file>\n\n<file path="notes.txt">\nhello\n</file>',
      );
      expect(withAttachments(loaded.prefix, "summarise")).toBe(`${loaded.prefix}\n\nsummarise`);
    } finally {
      cleanup();
    }
  });

  it("rejects a missing file, a directory and an oversized file", () => {
    const { dir, cleanup } = makeDir();
    try {
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "big.txt"), "x".repeat(64), "utf8");
      expect(loadRunAttachments(["nope.txt"], dir)).toEqual({ ok: false, error: "--file: cannot read nope.txt (no such file)" });
      expect(loadRunAttachments(["sub"], dir)).toEqual({ ok: false, error: "--file: sub is not a file" });
      expect(loadRunAttachments(["big.txt"], dir, 10)).toEqual({ ok: false, error: "--file: big.txt is larger than 10 bytes" });
    } finally {
      cleanup();
    }
  });

  it("exits with the usage code when --file names a missing file", async () => {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });
    const code = await runSubcommand.run(["--file", "missing.txt", "--output-format", "text", "hello"], {
      cwd: tmpdir(),
    });
    expect(code).toBe(RUN_EXIT_USAGE);
    expect(stderr.join("")).toContain("--file: cannot read missing.txt");
    expect(withAttachments("", "hello")).toBe("hello");
  });
});
