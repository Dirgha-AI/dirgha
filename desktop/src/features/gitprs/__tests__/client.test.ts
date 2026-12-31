import { describe, expect, it, vi } from "vitest";

import type { ClientRuntime } from "../../../rpc/contracts";
import { TransportError } from "../../../rpc/errors";
import {
  AppServerGitClient,
  gitErrorMessage,
  isGitUnavailable,
} from "../client";

function runtimeWith(
  handler: (method: string, params: unknown) => unknown,
): Pick<ClientRuntime, "request"> {
  return {
    request: vi.fn((method: string, params: unknown) => {
      const value = handler(method, params);
      if (value instanceof Error) return Promise.reject(value);
      return Promise.resolve(value);
    }) as unknown as ClientRuntime["request"],
  };
}

describe("isGitUnavailable", () => {
  it("treats transport disconnects as unavailable", () => {
    expect(isGitUnavailable(new TransportError("NOT_CONNECTED", "offline"))).toBe(true);
    expect(isGitUnavailable(new TransportError("CONNECTION_LOST", "lost"))).toBe(true);
  });

  it("treats the GIT_UNAVAILABLE service code as unavailable", () => {
    expect(
      isGitUnavailable(new TransportError("RPC_ERROR", "no repo", false, { code: "GIT_UNAVAILABLE" })),
    ).toBe(true);
  });

  it("lets a plain action failure through", () => {
    expect(
      isGitUnavailable(new TransportError("RPC_ERROR", "checkout failed", false, { code: "INVALID_REQUEST" })),
    ).toBe(false);
  });
});

describe("gitErrorMessage", () => {
  it("prefers the message over the code", () => {
    expect(gitErrorMessage(new TransportError("RPC_ERROR", "boom"))).toBe("boom");
  });
  it("falls back to the code", () => {
    expect(gitErrorMessage(new TransportError("NOT_CONNECTED", ""))).toBe("NOT_CONNECTED");
  });
});

describe("AppServerGitClient", () => {
  it("maps each method to the app-server contract", async () => {
    const calls: Array<[string, unknown]> = [];
    const client = new AppServerGitClient(
      runtimeWith((method, params) => {
        calls.push([method, params]);
        switch (method) {
          case "git/status":
            return { status: { repositoryRoot: "/repo", branch: "main" } };
          case "git/branch/list":
            return { branches: [{ name: "main", current: true, remote: false }] };
          case "git/pull-request/list":
            return { available: false, source: null, reason: "none", pullRequests: [] };
          case "git/branch/checkout":
            return { branch: "feat/x", changed: true };
          case "git/pull-request/files":
            return { files: [] };
          case "git/pull-request/diff":
            return { number: 3, files: [] };
          default:
            return {};
        }
      }),
      "t1",
    );

    expect((await client.status()).branch).toBe("main");
    expect((await client.branches())).toHaveLength(1);
    expect((await client.pullRequests()).available).toBe(false);
    expect(await client.checkout("feat/x")).toEqual({ branch: "feat/x", changed: true });
    expect((await client.pullRequestDiff(3)).files).toEqual([]);
    expect(await client.pullRequestFiles(3)).toEqual([]);

    expect(calls.map(([method]) => method)).toEqual([
      "git/status",
      "git/branch/list",
      "git/pull-request/list",
      "git/branch/checkout",
      "git/pull-request/diff",
      "git/pull-request/files",
    ]);
    // Every request is bound to the thread and carries its specific params.
    expect(calls[0][1]).toEqual({ threadId: "t1" });
    expect(calls[3][1]).toEqual({ threadId: "t1", branch: "feat/x" });
    expect(calls[4][1]).toEqual({ threadId: "t1", number: 3 });
    expect(calls[5][1]).toEqual({ threadId: "t1", number: 3 });
  });
});