import { describe, expect, it, vi } from "vitest";

import type { Turn } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import type { WorkspaceDispatch } from "./types";
import { retryTurnOperation } from "./turns";

const failedTurn: Turn = {
  id: "turn-failed",
  threadId: "thread-1",
  ordinal: 1,
  prompt: "Create native-smoke.txt",
  status: "failed",
  stopReason: "error",
  errorCode: "AGENT_EXECUTION_ERROR",
  errorMessage: "LLM connection 'openai' is disabled or has no credential",
  startedAt: "2026-07-16T00:00:01Z",
  completedAt: "2026-07-16T00:00:02Z",
};

describe("retryTurnOperation", () => {
  it("retries with the Session's current selection instead of the frozen profile", async () => {
    const snapshot = {
      turn: { ...failedTurn, id: "turn-retry", status: "queued" as const },
      items: [],
      approvals: [],
      originalTurnId: failedTurn.id,
    };
    const request = vi.fn(async () => snapshot);
    const dispatch = vi.fn() as unknown as WorkspaceDispatch;
    await retryTurnOperation(
      {
        runtime: { request } as unknown as ClientRuntime,
        dispatch,
        turns: [failedTurn],
        selectedThreadId: failedTurn.threadId,
        withBusy: async (operation) => operation(),
      },
      failedTurn.id,
    );

    expect(request).toHaveBeenCalledWith("turn/retry", {
      turnId: failedTurn.id,
      useCurrentSelection: true,
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "snapshot", snapshot });
  });

  it("ignores a turn from another Session", async () => {
    const request = vi.fn();
    const dispatch = vi.fn() as unknown as WorkspaceDispatch;
    await retryTurnOperation(
      {
        runtime: { request } as unknown as ClientRuntime,
        dispatch,
        turns: [failedTurn],
        selectedThreadId: "thread-2",
        withBusy: async (operation) => operation(),
      },
      failedTurn.id,
    );
    expect(request).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
