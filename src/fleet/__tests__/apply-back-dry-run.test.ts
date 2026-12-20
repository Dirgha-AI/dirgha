/**
 * Apply-back dry-run: the plan returns before any git commit, diff, patch
 * write or apply; under DRY_RUN an explicit real run is refused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DryRunRefusalError, DRY_RUN_ENV } from "../../safety/dry-run.js";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(() => {
    throw new Error("a dry-run must not run git");
  }),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: mocks.execFile };
});

import { applyBack } from "../apply-back.js";
import type { WorktreeHandle } from "../types.js";

const worktree: WorktreeHandle = {
  path: "/tmp/dirgha-dry-run-worktree",
  branch: "fleet/demo/patch",
  repoRoot: "/tmp/dirgha-dry-run-repo",
  baseCommit: "0123456789abcdef",
};

const savedDryRun = process.env[DRY_RUN_ENV];

beforeEach(() => {
  delete process.env[DRY_RUN_ENV];
  mocks.execFile.mockClear();
});

afterEach(() => {
  if (savedDryRun === undefined) delete process.env[DRY_RUN_ENV];
  else process.env[DRY_RUN_ENV] = savedDryRun;
});

describe("applyBack dry-run", () => {
  for (const strategy of ["3way", "merge", "cherry-pick"] as const) {
    it(`plans ${strategy} without committing or applying`, async () => {
      const result = await applyBack(worktree, { dryRun: true, strategy });
      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(result.appliedFiles).toEqual([]);
      expect(result.plan?.kind).toBe("git-commit");
      expect(result.plan?.steps.join("\n")).toContain(worktree.branch);
      expect(mocks.execFile).not.toHaveBeenCalled();
    });
  }

  it("plans by default while DRY_RUN is set, and refuses an explicit real run", async () => {
    process.env[DRY_RUN_ENV] = "1";
    const planned = await applyBack(worktree);
    expect(planned.dryRun).toBe(true);

    await expect(applyBack(worktree, { dryRun: false })).rejects.toBeInstanceOf(
      DryRunRefusalError,
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
  });
});
