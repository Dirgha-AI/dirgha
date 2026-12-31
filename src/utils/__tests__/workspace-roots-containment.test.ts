import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isValidCwdPath } from "../fs.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dirgha-contain-")));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("multi-root workspace containment", () => {
  it("accepts paths inside an --add-dir root and keeps the outer boundary closed", () => {
    const cwd = tempDir();
    const extra = tempDir();
    writeFileSync(join(extra, "note.txt"), "ok");
    const inside = isValidCwdPath(cwd, join(extra, "note.txt"), { extraRoots: [extra] });
    expect(inside.valid).toBe(true);
    expect(isValidCwdPath(cwd, join(extra, "note.txt")).valid).toBe(false);
    expect(isValidCwdPath(cwd, join(extra, "..", "outside.txt"), { extraRoots: [extra] }).valid).toBe(
      false,
    );
  });
});
