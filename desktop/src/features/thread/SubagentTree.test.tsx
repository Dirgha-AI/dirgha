import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { Thread, ThreadStatus } from "../../generated/app-server";
import { SubagentTree } from "./SubagentTree";

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

function thread(
  id: string,
  parentThreadId: string | null,
  status: ThreadStatus = "idle",
): Thread {
  return {
    id,
    parentThreadId,
    title: `Thread ${id}`,
    status,
    updatedAt: "2026-12-01T00:00:00Z",
  } as Thread;
}

describe("SubagentTree", () => {
  it("lists child and grandchild sessions with their status and opens one on click", () => {
    const onOpenThread = vi.fn();
    const threads = [
      thread("root", null),
      thread("child-a", "root", "running"),
      thread("grandchild", "child-a", "failed"),
      thread("child-b", "root"),
    ];

    render(
      <SubagentTree threads={threads} parentId="root" onOpenThread={onOpenThread} />,
    );

    const section = screen.getByRole("region", { name: "Subagents" });
    expect(section.textContent).toContain("3 child Sessions");
    expect(screen.getByText("Thread child-a")).toBeTruthy();
    expect(screen.getByText("Thread grandchild")).toBeTruthy();
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Thread grandchild/ }));
    expect(onOpenThread).toHaveBeenCalledWith("grandchild");
  });

  it("renders nothing when the session has no children", () => {
    const { container } = render(
      <SubagentTree
        threads={[thread("root", null)]}
        parentId="root"
        onOpenThread={vi.fn()}
      />,
    );
    expect(container.textContent).toBe("");
  });
});
