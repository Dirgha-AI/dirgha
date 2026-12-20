/**
 * `git/worktree/list` parser: valid records map to lane worktree facts and
 * every malformed envelope or field fails closed instead of becoming a
 * plausible default.
 */

import { describe, expect, it, vi } from "vitest";

import type { ClientRuntime } from "../../rpc/contracts";
import {
  isUnavailableWorktreeRpc,
  listRuntimeWorktrees,
  parseWorktreeListResult,
} from "./lanesWorktreeRpc";

function runtime(handler: (method: string, params: unknown) => Promise<unknown>) {
  return { request: vi.fn(handler) } as unknown as Pick<
    ClientRuntime,
    "request"
  >;
}

describe("parseWorktreeListResult", () => {
  it("maps complete records and normalises paths", () => {
    expect(
      parseWorktreeListResult({
        worktrees: [
          {
            path: "/repo/.worktrees/a/",
            branch: "feat/a",
            base: "main",
            baseBranch: "main",
            ahead: 2,
            behind: 1,
            detached: false,
            dirty: true,
          },
          {
            path: "/repo/.worktrees/detached",
            branch: null,
            base: null,
            baseBranch: "main",
            ahead: 0,
            behind: 0,
            detached: true,
          },
        ],
      }),
    ).toEqual([
      {
        path: "/repo/.worktrees/a",
        branch: "feat/a",
        base: "main",
        ahead: 2,
        behind: 1,
        detached: false,
        statusKnown: true,
      },
      {
        path: "/repo/.worktrees/detached",
        branch: null,
        base: "main",
        ahead: 0,
        behind: 0,
        detached: true,
        statusKnown: true,
      },
    ]);
  });

  it("returns null for a malformed envelope and drops pathless entries", () => {
    expect(parseWorktreeListResult(null)).toBeNull();
    expect(parseWorktreeListResult([])).toBeNull();
    expect(parseWorktreeListResult({ worktrees: "nope" })).toBeNull();
    expect(parseWorktreeListResult({ status: {} })).toBeNull();
    expect(
      parseWorktreeListResult({
        worktrees: [
          { path: "" },
          { branch: "feat/no-path" },
          "not-an-object",
          { path: "/repo/.worktrees/ok", branch: "feat/ok" },
        ],
      }),
    ).toEqual([
      {
        path: "/repo/.worktrees/ok",
        branch: "feat/ok",
        base: null,
        ahead: null,
        behind: null,
        detached: false,
        statusKnown: true,
      },
    ]);
  });

  it("never coerces mistyped counts or booleans", () => {
    expect(
      parseWorktreeListResult({
        worktrees: [
          {
            path: "/repo/.worktrees/a",
            branch: 42,
            base: { name: "main" },
            ahead: "12",
            behind: -3,
            detached: "yes",
          },
        ],
      }),
    ).toEqual([
      {
        path: "/repo/.worktrees/a",
        branch: null,
        base: null,
        ahead: null,
        behind: null,
        detached: false,
        statusKnown: true,
      },
    ]);
  });
});

describe("listRuntimeWorktrees", () => {
  it("calls git/worktree/list with the workspace path and parses", async () => {
    const request = runtime(async () => ({
      worktrees: [
        {
          path: "/repo/.worktrees/a",
          branch: "feat/a",
          base: "main",
          baseBranch: "main",
          ahead: 1,
          behind: 0,
          detached: false,
          dirty: false,
        },
      ],
    }));
    const worktrees = await listRuntimeWorktrees(request, {
      workspacePath: "/repo",
    });
    expect(worktrees).toHaveLength(1);
    expect(request.request).toHaveBeenCalledWith("git/worktree/list", {
      workspacePath: "/repo",
    });
  });

  it("uses threadId when no workspace path is available", async () => {
    const request = runtime(async () => ({ worktrees: [] }));
    await expect(
      listRuntimeWorktrees(request, { threadId: "thr-1" }),
    ).resolves.toEqual([]);
    expect(request.request).toHaveBeenCalledWith("git/worktree/list", {
      threadId: "thr-1",
    });
  });

  it("classifies only missing-method errors as unavailable", () => {
    expect(isUnavailableWorktreeRpc({ code: "-32601" })).toBe(true);
    expect(isUnavailableWorktreeRpc({ code: "UNSUPPORTED_METHOD" })).toBe(true);
    expect(
      isUnavailableWorktreeRpc({ message: "method not found: git/worktree/list" }),
    ).toBe(true);
    expect(isUnavailableWorktreeRpc({ code: "GIT_UNAVAILABLE" })).toBe(false);
    expect(isUnavailableWorktreeRpc({ code: "DISCONNECTED" })).toBe(false);
    expect(isUnavailableWorktreeRpc(null)).toBe(false);
  });
});
