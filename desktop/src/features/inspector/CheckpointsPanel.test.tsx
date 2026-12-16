import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CheckpointSummary } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { CheckpointsPanel } from "./CheckpointsPanel";

const summary: CheckpointSummary = {
  id: "thread-1-1000",
  sessionId: "thread-1",
  createdAt: "2026-12-01T10:00:00Z",
  label: "good state",
  cwd: "/workspace/proj",
  messageCount: 2,
  bytes: 512,
};

function runtime(request: ReturnType<typeof vi.fn>): ClientRuntime {
  return { request } as unknown as ClientRuntime;
}

function checkpointRuntime(
  list: unknown = { checkpoints: [summary] },
): { request: ReturnType<typeof vi.fn>; runtime: ClientRuntime } {
  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === "checkpoint/list") return list;
    if (method === "checkpoint/read") {
      return {
        checkpoint: {
          ...summary,
          messages: [
            { role: "user", content: "hello" },
            { role: "assistant", content: "world" },
          ],
        },
      };
    }
    if (method === "checkpoint/restore") {
      return { checkpoint: summary, restoredCount: 2 };
    }
    if (method === "checkpoint/delete") {
      return { deletedId: (params as { id: string }).id };
    }
    throw new Error(method);
  });
  return { request, runtime: runtime(request) };
}

describe("CheckpointsPanel", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("lists checkpoints for the active thread and previews messages", async () => {
    const { request, runtime: client } = checkpointRuntime();
    render(<CheckpointsPanel runtime={client} threadId="thread-1" />);

    expect(await screen.findByText("good state")).toBeTruthy();
    expect(request).toHaveBeenCalledWith("checkpoint/list", {
      sessionId: "thread-1",
    });

    fireEvent.click(screen.getByText("good state"));
    expect(await screen.findByText(/hello/)).toBeTruthy();
    expect(screen.getByText(/world/)).toBeTruthy();
    expect(request).toHaveBeenCalledWith("checkpoint/read", {
      id: "thread-1-1000",
    });
  });

  it("restores only after confirmation, then refreshes", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { request, runtime: client } = checkpointRuntime();
    render(<CheckpointsPanel runtime={client} threadId="thread-1" />);
    fireEvent.click(await screen.findByText("good state"));

    // Declined: no restore call.
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(
      request.mock.calls.filter(([method]) => method === "checkpoint/restore"),
    ).toHaveLength(0);

    confirm.mockReturnValue(true);
    const callsBefore = request.mock.calls.filter(
      ([method]) => method === "checkpoint/list",
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(
        request.mock.calls.filter(
          ([method]) => method === "checkpoint/restore",
        ),
      ).toHaveLength(1),
    );
    expect(request).toHaveBeenCalledWith("checkpoint/restore", {
      id: "thread-1-1000",
      sessionId: "thread-1",
    });
    await waitFor(() =>
      expect(
        request.mock.calls.filter(
          ([method]) => method === "checkpoint/list",
        ).length,
      ).toBeGreaterThan(callsBefore),
    );
  });

  it("shows an empty state when no checkpoints exist", async () => {
    const { runtime: client } = checkpointRuntime({ checkpoints: [] });
    render(<CheckpointsPanel runtime={client} threadId="thread-1" />);
    expect(
      await screen.findByText("No checkpoints saved for this thread yet."),
    ).toBeTruthy();
  });

  it("surfaces list errors instead of an empty state", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "checkpoint/list") {
        throw new Error("checkpoints unavailable");
      }
      throw new Error(method);
    });
    render(
      <CheckpointsPanel runtime={runtime(request)} threadId="thread-1" />,
    );
    expect(await screen.findByText("checkpoints unavailable")).toBeTruthy();
    expect(screen.queryByText("No checkpoints saved for this thread yet.")).toBeNull();
  });
});
