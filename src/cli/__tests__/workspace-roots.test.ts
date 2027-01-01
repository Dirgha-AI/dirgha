import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAddDirs, workspaceRoots } from "../workspace-roots.js";

const roots: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-roots-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("--add-dir workspace roots", () => {
  it("resolves and deduplicates existing directories", () => {
    const base = tempDir();
    mkdirSync(join(base, "extra"));
    const extra = realpathSync(join(base, "extra"));
    const result = resolveAddDirs(base, ["extra", "extra", "."]);
    expect(result).toEqual({ ok: true, roots: [extra] });
    expect(workspaceRoots(base, result.roots)).toEqual([resolve(base), extra]);
  });

  it("rejects missing paths and files before any tool runs", () => {
    const base = tempDir();
    writeFileSync(join(base, "file.txt"), "x");
    expect(resolveAddDirs(base, ["missing"])).toMatchObject({
      ok: false,
      error: expect.stringContaining("directory not found"),
    });
    expect(resolveAddDirs(base, ["file.txt"])).toMatchObject({
      ok: false,
      error: expect.stringContaining("not a directory"),
    });
  });
});
