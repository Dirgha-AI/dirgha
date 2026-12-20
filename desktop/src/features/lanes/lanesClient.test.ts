/**
 * Runtime lanes client tests: session mapping, one status read per worktree,
 * partial status failures, and offline/error/unexpected-shape classification.
 * The fake runtime is the only transport; no network, no app server.
 */

import { describe, expect, it, vi } from "vitest";

import type { ClientRuntime } from "../../rpc/contracts";
import { createRuntimeLanesClient } from "./lanesClient";

type Request = Pick<ClientRuntime, "request">;

function runtime(
  handler: (method: string, params: unknown) => Promise<unknown>,
): Request {
  return {
    request: vi.fn(handler),
  } as unknown as Request;
}

function thread(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "thr-1",
    title: "Fix the parser",
    status: "idle",
    worktreePath: "/repo/.worktrees/a",
    workspacePath: "/repo",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function gitStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repositoryRoot: "/repo",
    branch: "feat/a",
    upstream: "origin/feat/a",
    ahead: 2,
    behind: 1,
    detached: false,
    entries: [],
    ...overrides,
  };
}

describe("createRuntimeLanesClient", () => {
  it("maps sessions and reads one git status per worktree", async () => {
    const request = runtime(async (method) => {
      if (method === "thread/list") {
        return {
          threads: [
            thread(),
            thread({ id: "thr-2", title: "Second", worktreePath: null }),
          ],
        };
      }
      return { status: gitStatus() };
    });
    const result = await createRuntimeLanesClient(request).load();

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.snapshot.sessions).toHaveLength(2);
    expect(result.snapshot.sessions[0]).toMatchObject({
      id: "thr-1",
      title: "Fix the parser",
      worktreePath: "/repo/.worktrees/a",
      workspacePath: "/repo",
    });
    expect(result.snapshot.pullRequests).toBeNull();
    expect(result.snapshot.worktrees).toEqual([
      {
        path: "/repo/.worktrees/a",
        branch: "feat/a",
        base: null,
        ahead: 2,
        behind: 1,
        detached: false,
        statusKnown: true,
      },
    ]);
    expect(request.request).toHaveBeenCalledWith("thread/list", {
      includeArchived: false,
      limit: 500,
    });
    expect(request.request).toHaveBeenCalledWith("git/status", {
      threadId: "thr-1",
    });
    // Read once for the worktree, never for the session without one.
    expect(
      vi
        .mocked(request.request)
        .mock.calls.filter(([method]) => method === "git/status"),
    ).toHaveLength(1);
  });

  it("keeps the lane when one worktree's status read fails", async () => {
    const request = runtime(async (method, params) => {
      if (method === "thread/list") {
        return {
          threads: [
            thread({ id: "a", worktreePath: "/repo/.worktrees/a" }),
            thread({ id: "b", worktreePath: "/repo/.worktrees/b" }),
          ],
        };
      }
      const threadId = (params as { threadId: string }).threadId;
      if (threadId === "b") throw new Error("git unavailable");
      return { status: gitStatus() };
    });
    const result = await createRuntimeLanesClient(request).load();

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.snapshot.worktrees).toHaveLength(2);
    expect(result.snapshot.worktrees[0].statusKnown).toBe(true);
    expect(result.snapshot.worktrees[1]).toMatchObject({
      path: "/repo/.worktrees/b",
      branch: null,
      ahead: null,
      behind: null,
      statusKnown: false,
    });
  });

  it("reports a disconnected runtime as offline, not empty", async () => {
    const request = runtime(async () => {
      throw { code: "DISCONNECTED", message: "The app server is offline." };
    });
    await expect(createRuntimeLanesClient(request).load()).resolves.toEqual({
      kind: "offline",
      message: "The app server is offline.",
    });
  });

  it("reports an ordinary failure as an error", async () => {
    const request = runtime(async () => {
      throw { code: "RPC_ERROR", message: "thread/list failed" };
    });
    await expect(createRuntimeLanesClient(request).load()).resolves.toEqual({
      kind: "error",
      message: "thread/list failed",
    });
  });

  it("refuses an unexpected session list instead of inventing lanes", async () => {
    const request = runtime(async () => ({ threads: "nope" }));
    await expect(createRuntimeLanesClient(request).load()).resolves.toEqual({
      kind: "error",
      message: "The app server returned an unexpected session list.",
    });
  });

  it("aborts cleanly when the caller unmounts", async () => {
    const request = runtime(async () => ({ threads: [thread()] }));
    const controller = new AbortController();
    controller.abort();
    await expect(
      createRuntimeLanesClient(request).load(controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
