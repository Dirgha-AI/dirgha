import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FileDiff, Thread } from "../../generated/app-server";
import type { DesktopInspectorTab } from "../../app/useDesktopUi";
import type { ClientRuntime } from "../../rpc/contracts";
import { Inspector } from "./Inspector";

vi.mock("../workbench/LocalMonacoEditor", () => ({
  default: () => <textarea aria-label="File editor" />,
}));

const thread: Thread = {
  id: "thread-1",
  projectId: "project-1",
  parentThreadId: null,
  title: "Thread",
  mode: "code",
  status: "idle",
  model: null,
  connectionId: null,
  reasoningEffort: null,
  contextWindow: null,
  accessPresetOverride: null,
  workspacePath: "/workspace/thread-1",
  worktreePath: null,
  createdAt: "2026-07-16T00:00:00Z",
  updatedAt: "2026-07-16T00:00:00Z",
  archivedAt: null,
};

function diff(path: string): FileDiff {
  return {
    path,
    originalPath: null,
    status: "modified",
    binary: false,
    additions: 1,
    deletions: 1,
    revision: `rev-${path}`,
    hunks: [],
  };
}

function workbenchRuntime() {
  const request = vi.fn(async (method: string) => {
    switch (method) {
      case "file/list":
        return { entries: [], truncated: false };
      case "git/status":
        return { status: null };
      case "git/branch/list":
        return { branches: [] };
      case "git/pull-request/list":
        return { available: false, reason: "no remote", pullRequests: [] };
      case "git/diff":
        return { files: [diff("main.ts")] };
      case "test/discover":
        return { commands: [] };
      default:
        return {};
    }
  });
  return { request, runtime: { request } as unknown as ClientRuntime };
}

function TestInspector({
  runtime,
  initialTab = "files",
}: {
  runtime: ClientRuntime;
  initialTab?: DesktopInspectorTab;
}) {
  const [tab, setTab] = useState<DesktopInspectorTab>(initialTab);
  return (
    <Inspector
      runtime={runtime}
      thread={thread}
      trusted
      turns={[]}
      items={[]}
      workflows={[]}
      artifacts={[]}
      selectedItemId={null}
      tab={tab}
      onSelectItem={vi.fn()}
      onTabChange={setTab}
      onDirtyChange={vi.fn()}
      onClose={vi.fn()}
    />
  );
}

function inspectorTabs(): HTMLElement[] {
  const tablist = screen.getByRole("tablist", { name: "Inspector views" });
  return within(tablist).getAllByRole("tab");
}

function selectedIndex(tabs: HTMLElement[]): number {
  return tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true");
}

function expectOnlySelectedIsTabbable(tabs: HTMLElement[], index: number): void {
  tabs.forEach((tab, position) => {
    expect(tab.tabIndex).toBe(position === index ? 0 : -1);
    expect(tab.getAttribute("aria-selected")).toBe(
      position === index ? "true" : "false",
    );
  });
  expect(document.activeElement).toBe(tabs[index]);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Inspector tablist keyboard support", () => {
  it("uses a roving tabindex with only the selected tab in the tab order", () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} initialTab="artifacts" />);

    const tabs = inspectorTabs();
    expect(tabs).toHaveLength(11);
    expect(selectedIndex(tabs)).toBe(3);
    expect(tabs[3]?.textContent).toContain("artifacts");
    tabs.forEach((tab, position) => {
      expect(tab.tabIndex).toBe(position === 3 ? 0 : -1);
      expect(tab.getAttribute("aria-selected")).toBe(
        position === 3 ? "true" : "false",
      );
    });
  });

  it("moves selection and focus with ArrowLeft, ArrowRight, Home and End", async () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} initialTab="files" />);

    const tabs = inspectorTabs();
    expect(selectedIndex(tabs)).toBe(1);
    tabs[1]?.focus();

    fireEvent.keyDown(tabs[1]!, { key: "ArrowRight" });
    await waitFor(() => expect(selectedIndex(tabs)).toBe(2));
    expectOnlySelectedIsTabbable(tabs, 2);

    fireEvent.keyDown(tabs[2]!, { key: "ArrowLeft" });
    await waitFor(() => expect(selectedIndex(tabs)).toBe(1));
    expectOnlySelectedIsTabbable(tabs, 1);

    fireEvent.keyDown(tabs[1]!, { key: "Home" });
    await waitFor(() => expect(selectedIndex(tabs)).toBe(0));
    expectOnlySelectedIsTabbable(tabs, 0);

    fireEvent.keyDown(tabs[0]!, { key: "End" });
    await waitFor(() => expect(selectedIndex(tabs)).toBe(tabs.length - 1));
    expectOnlySelectedIsTabbable(tabs, tabs.length - 1);

    // ArrowRight wraps from the last tab back to the first.
    fireEvent.keyDown(tabs[tabs.length - 1]!, { key: "ArrowRight" });
    await waitFor(() => expect(selectedIndex(tabs)).toBe(0));
    expectOnlySelectedIsTabbable(tabs, 0);

    // ArrowLeft wraps from the first tab to the last.
    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    await waitFor(() => expect(selectedIndex(tabs)).toBe(tabs.length - 1));
    expectOnlySelectedIsTabbable(tabs, tabs.length - 1);
  });

  it("keeps click selection working and updates the roving tabindex", async () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} initialTab="files" />);

    const tabs = inspectorTabs();
    fireEvent.click(tabs[2]!);
    await waitFor(() => expect(selectedIndex(tabs)).toBe(2));
    tabs.forEach((tab, position) => {
      expect(tab.tabIndex).toBe(position === 2 ? 0 : -1);
    });
    expect(
      document.getElementById("inspector-panel")?.getAttribute("aria-labelledby"),
    ).toBe("inspector-tab-verify");
  });

  it("exposes the real review-panel toggle binding via aria-keyshortcuts", () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} initialTab="files" />);

    const close = screen.getByRole("button", { name: "Close review panel" });
    expect(close.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+B");
    const inspector = screen.getByRole("complementary", { name: "Inspector" });
    expect(inspector.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+B");
  });
});
