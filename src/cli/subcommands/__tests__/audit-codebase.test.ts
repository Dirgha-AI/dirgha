import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditCodebaseSubcommand } from "../audit-codebase.js";
import { capture } from "./capture-stdio.js";

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("dirgha audit-codebase", () => {
  it("prints the option list for --help", async () => {
    const { code, out } = await capture(() =>
      auditCodebaseSubcommand.run(["--help"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("--root=<dir>");
    expect(out).toContain("--concurrency=<n>");
  });

  it("fails with a clear message when the root has no module directories", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-audit-codebase-"));
    dirs.push(dir);
    const { code, err } = await capture(() =>
      auditCodebaseSubcommand.run([`--root=${dir}`, "--out=unused.md"], { cwd: dir }),
    );
    expect(code).toBe(1);
    expect(err).toContain(`No modules found under ${dir}`);
  });

});
