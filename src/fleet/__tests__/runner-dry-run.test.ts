/**
 * Fleet dispatch dry-run: the plan returns before any repo probe, worktree,
 * model call, ledger write or event emission.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { DryRunRefusalError, DRY_RUN_ENV } from "../../safety/dry-run.js";

const mocks = vi.hoisted(() => ({
  createWorktree: vi.fn(async () => {
    throw new Error("a dry-run must not create a worktree");
  }),
  getRepoRoot: vi.fn(async () => {
    throw new Error("a dry-run must not probe the repo");
  }),
}));

vi.mock("../worktree.js", () => ({
  createWorktree: mocks.createWorktree,
  getRepoRoot: mocks.getRepoRoot,
  destroyWorktree: vi.fn(async () => {}),
  slug: (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 30),
}));

import { runFleet } from "../runner.js";

const subtasks = [
  { id: "explore", title: "Explore", task: "read the code", type: "explore" as const },
  { id: "patch", title: "Patch", task: "make the change", type: "code" as const },
];

const savedDryRun = process.env[DRY_RUN_ENV];

beforeEach(() => {
  delete process.env[DRY_RUN_ENV];
  mocks.createWorktree.mockClear();
  mocks.getRepoRoot.mockClear();
});

afterEach(() => {
  if (savedDryRun === undefined) delete process.env[DRY_RUN_ENV];
  else process.env[DRY_RUN_ENV] = savedDryRun;
});

describe("runFleet dry-run", () => {
  it("returns a plan without worktrees, agents or repo access", async () => {
    const result = await runFleet({
      goal: "add a test",
      subtasks,
      dryRun: true,
      cwd: tmpdir(),
    });

    expect(result.dryRun).toBe(true);
    expect(result.worktrees).toEqual([]);
    expect(result.agents).toEqual([]);
    expect(result.totalTokens).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
    });
    expect(result.plan?.kind).toBe("fleet-dispatch");
    expect(result.plan?.steps.join("\n")).toContain("subtask explore (explore)");
    expect(result.plan?.steps.join("\n")).toContain("subtask patch (code)");
    expect(mocks.createWorktree).not.toHaveBeenCalled();
    expect(mocks.getRepoRoot).not.toHaveBeenCalled();
  });

  it("is deterministic across calls", async () => {
    const a = await runFleet({ goal: "add a test", subtasks, dryRun: true, cwd: tmpdir() });
    const b = await runFleet({ goal: "add a test", subtasks, dryRun: true, cwd: tmpdir() });
    expect(a.plan).toEqual(b.plan);
  });

  it("plans by default while DRY_RUN is set, and refuses an explicit real run", async () => {
    process.env[DRY_RUN_ENV] = "1";
    const planned = await runFleet({ goal: "add a test", subtasks, cwd: tmpdir() });
    expect(planned.dryRun).toBe(true);
    expect(mocks.getRepoRoot).not.toHaveBeenCalled();

    await expect(
      runFleet({ goal: "add a test", subtasks, dryRun: false, cwd: tmpdir() }),
    ).rejects.toBeInstanceOf(DryRunRefusalError);
    expect(mocks.getRepoRoot).not.toHaveBeenCalled();
  });

  it("plans a decomposition without calling the planner model", async () => {
    const result = await runFleet({ goal: "brand new goal", dryRun: true, cwd: tmpdir() });
    expect(result.plan?.steps.join("\n")).toContain("would decompose the goal");
  });
});
