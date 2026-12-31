/**
 * DE-13 (Trae parity): rewind-to-message pairs the checkpoint restore (files)
 * with a thread fork at the checkpoint's message boundary.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CheckpointSummary, Thread } from "../../generated/app-server";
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

const forkedThread = {
  id: "thread-2",
  title: "good state · rewound",
} as Thread;

function rewindRuntime() {
  const request = vi.fn(async (method: string) => {
    if (method === "checkpoint/list") return { checkpoints: [summary] };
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
    if (method === "thread/fork") return { thread: forkedThread };
    throw new Error(method);
  });
  return { request, runtime: { request } as unknown as ClientRuntime };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("conversation rewind-to-message", () => {
  it("restores the checkpoint and forks the thread at its message boundary", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { request, runtime } = rewindRuntime();
    render(<CheckpointsPanel runtime={runtime} threadId="thread-1" />);

    fireEvent.click(await screen.findByText("good state"));
    await screen.findByText(/hello/);
    fireEvent.click(screen.getByRole("button", { name: "Rewind" }));

    await waitFor(() =>
      expect(
        request.mock.calls.some(([method]) => method === "thread/fork"),
      ).toBe(true),
    );
    expect(request).toHaveBeenCalledWith("checkpoint/restore", {
      id: summary.id,
      sessionId: "thread-1",
    });
    expect(request).toHaveBeenCalledWith("thread/fork", {
      threadId: "thread-1",
      title: "good state · rewound",
      fromMessageIndex: 2,
    });
    expect(
      await screen.findByText(/Rewound — opened new thread/),
    ).toBeTruthy();
  });

  it("does nothing when the confirmation is declined", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const { request, runtime } = rewindRuntime();
    render(<CheckpointsPanel runtime={runtime} threadId="thread-1" />);

    fireEvent.click(await screen.findByText("good state"));
    await screen.findByText(/hello/);
    fireEvent.click(screen.getByRole("button", { name: "Rewind" }));

    await waitFor(() => expect(window.confirm).toHaveBeenCalled());
    expect(
      request.mock.calls.filter(
        ([method]) =>
          method === "checkpoint/restore" || method === "thread/fork",
      ),
    ).toHaveLength(0);
  });
});
