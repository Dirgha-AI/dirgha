/**
 * RPC-backed lanes client: `git/worktree/list` is the primary worktree
 * source (including worktrees without sessions), with the session-derived
 * fallback reserved for servers that do not implement the method.
 */

import { describe, expect, it, vi } from "vitest";

import type { ClientRuntime } from "../../rpc/contracts";
import { createRuntimeLanesClient } from "./lanesClient";

type Request = Pick<ClientRuntime, "request">;

function runtime(
  handler: (method: string, params: unknown) => Promise<unknown>,
): Request {
  return { request: vi.fn(handler) } as unknown as Request;
}

function thread(overrides: Record<string, unknown> = {}) {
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

function worktree(overrides: Record<string, unknown> = {}) {
  return {
    path: "/repo/.worktrees/a",
    branch: "feat/a",
    base: "main",
    baseBranch: "main",
    ahead: 2,
    behind: 1,
    detached: false,
    dirty: false,
    ...overrides,
  };
}

describe("createRuntimeLanesClient via git/worktree/list", () => {
  it("uses the RPC worktree list including worktrees with no sessions", async () => {
    const request = runtime(async (method) => {
      if (method === "thread/list") return { threads: [thread()] };
      if (method === "git/worktree/list") {
        return {
          worktrees: [
            worktree(),
            worktree({
              path: "/repo/.worktrees/empty",
              branch: "feat/empty",
              ahead: 0,
              behind: 3,
            }),
          ],
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const result = await createRuntimeLanesClient(request).load();

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.snapshot.worktreeSource).toBe("rpc");
    expect(result.snapshot.worktrees).toHaveLength(2);
    expect(result.snapshot.worktrees[1]).toMatchObject({
      path: "/repo/.worktrees/empty",
      branch: "feat/empty",
      base: "main",
      ahead: 0,
      behind: 3,
      statusKnown: true,
    });
    expect(request.request).toHaveBeenCalledWith("git/worktree/list", {
      workspacePath: "/repo",
    });
    expect(
      vi
        .mocked(request.request)
        .mock.calls.filter(([method]) => method === "git/status"),
    ).toHaveLength(0);
  });

  it("calls the worktree list once per distinct workspace", async () => {
    const request = runtime(async (method) => {
      if (method === "thread/list") {
        return {
          threads: [
            thread({ id: "one", workspacePath: "/repo" }),
            thread({ id: "two", workspacePath: "/repo/" }),
          ],
        };
      }
      return { worktrees: [worktree()] };
    });
    await createRuntimeLanesClient(request).load();
    expect(
      vi
        .mocked(request.request)
        .mock.calls.filter(([method]) => method === "git/worktree/list"),
    ).toHaveLength(1);
  });

  it("falls back to session grouping with an honest source when the method is absent", async () => {
    const request = runtime(async (method) => {
      if (method === "thread/list") return { threads: [thread()] };
      if (method === "git/worktree/list") {
        throw { code: "-32601", message: "method not found: git/worktree/list" };
      }
      if (method === "git/status") {
        return {
          status: {
            repositoryRoot: "/repo",
            branch: "feat/a",
            ahead: 2,
            behind: 1,
            detached: false,
            entries: [],
          },
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const result = await createRuntimeLanesClient(request).load();

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.snapshot.worktreeSource).toBe("sessions");
    expect(result.snapshot.worktrees).toHaveLength(1);
    expect(result.snapshot.worktrees[0]).toMatchObject({
      path: "/repo/.worktrees/a",
      branch: "feat/a",
      statusKnown: true,
    });
    expect(request.request).toHaveBeenCalledWith("git/status", {
      threadId: "thr-1",
    });
  });

  it("treats an unexpected worktree list shape as unavailable, not as fact", async () => {
    const request = runtime(async (method) => {
      if (method === "thread/list") return { threads: [thread()] };
      if (method === "git/worktree/list") return { worktrees: "nope" };
      if (method === "git/status") {
        return {
          status: { branch: "feat/a", ahead: 0, behind: 0, detached: false },
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const result = await createRuntimeLanesClient(request).load();
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.snapshot.worktreeSource).toBe("sessions");
    expect(result.snapshot.worktrees[0]).toMatchObject({ branch: "feat/a" });
  });

  it("does not hide an ordinary repository failure behind the fallback", async () => {
    const request = runtime(async (method) => {
      if (method === "thread/list") return { threads: [thread()] };
      if (method === "git/worktree/list") {
        throw { code: "GIT_UNAVAILABLE", message: "git worktree list failed" };
      }
      return { status: { branch: "feat/a", ahead: 0, behind: 0, detached: false } };
    });
    await expect(createRuntimeLanesClient(request).load()).resolves.toEqual({
      kind: "error",
      message: "git worktree list failed",
    });
  });

  it("reports offline when the worktree list read loses the connection", async () => {
    const request = runtime(async (method) => {
      if (method === "thread/list") return { threads: [thread()] };
      if (method === "git/worktree/list") {
        throw { code: "DISCONNECTED", message: "The app server is offline." };
      }
      return {};
    });
    await expect(createRuntimeLanesClient(request).load()).resolves.toEqual({
      kind: "offline",
      message: "The app server is offline.",
    });
  });

  it("uses the explicit workspacePath option when sessions have none", async () => {
    const request = runtime(async (method, params) => {
      if (method === "thread/list") {
        return { threads: [thread({ worktreePath: null, workspacePath: null })] };
      }
      expect(params).toEqual({ workspacePath: "/repo" });
      return { worktrees: [worktree()] };
    });
    const result = await createRuntimeLanesClient(request, {
      workspacePath: "/repo",
    }).load();
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.snapshot.worktrees).toHaveLength(1);
  });
});
