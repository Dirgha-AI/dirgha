/**
 * Worktrees reported without any session still become lanes: the app server
 * knows about them even when Dirgha has never run there.
 */

import { describe, expect, it } from "vitest";

import { buildLanes } from "./lanesModel";
import type {
  LaneSessionRecord,
  LaneSnapshot,
  LaneWorktreeRecord,
} from "./lanesTypes";

function session(overrides: Partial<LaneSessionRecord> = {}): LaneSessionRecord {
  return {
    id: "ses-1",
    title: "Session",
    status: "idle",
    worktreePath: "/repo/.worktrees/a",
    workspacePath: "/repo",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function worktree(
  overrides: Partial<LaneWorktreeRecord> = {},
): LaneWorktreeRecord {
  return {
    path: "/repo/.worktrees/a",
    branch: "feat/a",
    base: "main",
    ahead: 1,
    behind: 0,
    detached: false,
    statusKnown: true,
    ...overrides,
  };
}

function snapshot(overrides: Partial<LaneSnapshot> = {}): LaneSnapshot {
  return {
    sessions: [],
    worktrees: [],
    pullRequests: null,
    ...overrides,
  };
}

describe("buildLanes worktrees without sessions", () => {
  it("renders a lane for every reported worktree even with no sessions", () => {
    const build = buildLanes(
      snapshot({
        sessions: [session()],
        worktrees: [
          worktree(),
          worktree({
            path: "/repo/.worktrees/empty",
            branch: "feat/empty",
            base: "main",
            ahead: 4,
            behind: 2,
          }),
        ],
        worktreeSource: "rpc",
      }),
    );
    expect(build.lanes.map((lane) => lane.key)).toEqual([
      "/repo/.worktrees/a",
      "/repo/.worktrees/empty",
    ]);
    const empty = build.lanes[1];
    expect(empty).toMatchObject({
      worktreePath: "/repo/.worktrees/empty",
      branch: "feat/empty",
      base: "main",
      ahead: 4,
      behind: 2,
      statusUnavailable: false,
      missingWorktree: false,
      unattached: false,
    });
    expect(empty.sessions).toEqual([]);
    expect(build.worktreeSource).toBe("rpc");
  });

  it("keeps the fallback source visible and flags duplicate branches", () => {
    const build = buildLanes(
      snapshot({
        sessions: [],
        worktrees: [
          worktree(),
          worktree({ path: "/repo/.worktrees/b", branch: "feat/a" }),
        ],
        worktreeSource: "sessions",
      }),
    );
    expect(build.lanes).toHaveLength(2);
    expect(build.worktreeSource).toBe("sessions");
    expect(build.conflicts).toContain(
      "Branch feat/a is checked out in 2 worktrees.",
    );
  });

  it("defaults legacy snapshots without a source to the primary rpc state", () => {
    const build = buildLanes(snapshot({ worktrees: [worktree()] }));
    expect(build.worktreeSource).toBe("rpc");
    expect(build.lanes).toHaveLength(1);
  });
});
