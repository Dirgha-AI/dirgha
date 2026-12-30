import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import type { Thread } from "../../generated/app-server";
import { SessionTree } from "./SessionTree";
import { __resetSessionTreeStoreForTests } from "./sessionTreeStore";

const STORAGE_KEY = "deepcode.desktop.sessionTree.v1";

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    projectId: "project-1",
    parentThreadId: null,
    title: overrides.id,
    mode: "code",
    status: "idle",
    model: null,
    connectionId: null,
    reasoningEffort: null,
    contextWindow: null,
    accessPresetOverride: null,
    workspacePath: "/workspace",
    worktreePath: null,
    createdAt: "2026-07-16T00:00:00Z",
    updatedAt: "2026-07-16T00:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function tree(
  threads: Thread[],
  options: {
    width?: number;
    query?: string;
    selectedThreadId?: string | null;
    onSelectThread?: (threadId: string) => void;
    previewLimit?: number;
  },
) {
  return (
    <SessionTree
      threads={threads}
      selectedThreadId={options.selectedThreadId ?? null}
      busy={false}
      width={options.width}
      query={options.query}
      previewLimit={options.previewLimit}
      onSelectThread={options.onSelectThread ?? vi.fn()}
      onRenameThread={vi.fn(async () => undefined)}
      onArchiveThread={vi.fn(async () => undefined)}
      onDeleteThread={vi.fn(async () => undefined)}
    />
  );
}

function renderTree(
  threads: Thread[],
  options: {
    width?: number;
    query?: string;
    selectedThreadId?: string | null;
    onSelectThread?: (threadId: string) => void;
    previewLimit?: number;
  } = {},
) {
  const onSelectThread = options.onSelectThread ?? vi.fn();
  const view = render(tree(threads, { ...options, onSelectThread }));
  const rerender = (next: { selectedThreadId?: string | null } = {}) =>
    view.rerender(
      tree(threads, {
        ...options,
        onSelectThread,
        selectedThreadId:
          next.selectedThreadId === undefined
            ? options.selectedThreadId ?? null
            : next.selectedThreadId,
      }),
    );
  return { unmount: view.unmount, rerender, onSelectThread };
}

function rowFor(threadId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(
    `[role="treeitem"][data-thread-id="${threadId}"]`,
  );
  if (!row) throw new Error(`no row for ${threadId}`);
  return row;
}

function chain(depth: number): Thread[] {
  const threads: Thread[] = [];
  for (let level = 0; level <= depth; level += 1) {
    threads.push(
      makeThread({
        id: `level-${level}`,
        title: `Level ${level}`,
        parentThreadId: level === 0 ? null : `level-${level - 1}`,
      }),
    );
  }
  return threads;
}

beforeEach(() => {
  window.localStorage.clear();
  __resetSessionTreeStoreForTests();
  initI18n();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  __resetSessionTreeStoreForTests();
});

describe("widths", () => {
  it("renders nested levels at 320, 768 and 1440 with a capped indent", () => {
    const threads = chain(8);
    const expectedDeepIndent: Record<number, string> = {
      320: "96px",
      768: "112px",
      1440: "112px",
    };

    for (const width of [320, 768, 1440]) {
      const { unmount } = renderTree(threads, { width });
      const rows = screen.getAllByRole("treeitem");

      expect(rows).toHaveLength(9);
      expect(rows.map((row) => row.getAttribute("aria-level"))).toEqual([
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
      ]);
      expect(rowFor("level-0").getAttribute("style") ?? "").toMatch(
        /padding-inline-start:\s*0px/,
      );
      expect(rowFor("level-2").getAttribute("style") ?? "").toMatch(
        /padding-inline-start:\s*28px/,
      );
      expect(rowFor("level-8").getAttribute("style") ?? "").toMatch(
        new RegExp(`padding-inline-start:\\s*${expectedDeepIndent[width]}`),
      );
      unmount();
    }
  }, 30_000);
});

describe("nesting and collapse", () => {
  const threads = [
    makeThread({ id: "parent", title: "Parent Session" }),
    makeThread({
      id: "child",
      title: "Child Session",
      parentThreadId: "parent",
      updatedAt: "2026-07-16T01:00:00Z",
    }),
    makeThread({
      id: "grandchild",
      title: "Grandchild Session",
      parentThreadId: "child",
      updatedAt: "2026-07-16T02:00:00Z",
    }),
  ];

  it("collapses children, keeps the state, and restores it after a remount", () => {
    const first = renderTree(threads);
    expect(screen.getAllByRole("treeitem")).toHaveLength(3);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Collapse child Sessions of Parent Session",
      }),
    );
    expect(screen.getAllByRole("treeitem")).toHaveLength(1);
    expect(rowFor("parent").getAttribute("aria-expanded")).toBe("false");
    expect(window.localStorage.getItem(STORAGE_KEY)).toContain("parent");

    first.unmount();
    __resetSessionTreeStoreForTests();
    renderTree(threads);

    expect(screen.getAllByRole("treeitem")).toHaveLength(1);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand child Sessions of Parent Session",
      }),
    );
    expect(screen.getAllByRole("treeitem")).toHaveLength(3);
    expect(rowFor("parent").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("defensive lineage", () => {
  it("renders orphans, self-parents and loops exactly once", () => {
    renderTree([
      makeThread({ id: "normal", title: "Normal" }),
      makeThread({ id: "orphan", title: "Orphan", parentThreadId: "gone" }),
      makeThread({ id: "self", title: "Self", parentThreadId: "self" }),
      makeThread({ id: "a", title: "A", parentThreadId: "b" }),
      makeThread({ id: "b", title: "B", parentThreadId: "a" }),
    ]);

    const ids = screen
      .getAllByRole("treeitem")
      .map((row) => row.getAttribute("data-thread-id"));
    expect(new Set(ids)).toEqual(
      new Set(["normal", "orphan", "self", "a", "b"]),
    );
    expect(ids).toHaveLength(5);
    expect(rowFor("orphan").hasAttribute("data-detached")).toBe(true);
    expect(rowFor("self").hasAttribute("data-detached")).toBe(true);
  });
});

describe("status badges", () => {
  it("badges running, failed and idle Sessions", () => {
    renderTree([
      makeThread({ id: "run", title: "Running work", status: "running" }),
      makeThread({ id: "fail", title: "Failed work", status: "failed" }),
      makeThread({ id: "rest", title: "Idle work", status: "idle" }),
    ]);

    expect(within(rowFor("run")).getByText("Running")).toBeTruthy();
    expect(within(rowFor("fail")).getByText("Failed")).toBeTruthy();
    expect(within(rowFor("rest")).getByText("Idle")).toBeTruthy();
    expect(within(rowFor("run")).getByLabelText("running")).toBeTruthy();
    expect(within(rowFor("fail")).getByLabelText("failed")).toBeTruthy();
  });
});

describe("unread indicator", () => {
  const threads = [
    makeThread({ id: "parent", title: "Parent" }),
    makeThread({
      id: "child",
      title: "Child",
      parentThreadId: "parent",
      updatedAt: "2026-07-16T05:00:00Z",
    }),
  ];

  it("marks an updated child, rolls up to a collapsed parent, clears on open", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        collapsed: [],
        seen: { child: "2026-07-16T04:00:00Z" },
      }),
    );
    __resetSessionTreeStoreForTests();
    const { onSelectThread, rerender } = renderTree(threads);

    expect(
      within(rowFor("child")).getByRole("img", { name: "Unread activity" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Collapse child Sessions of Parent",
      }),
    );
    expect(screen.getAllByRole("treeitem")).toHaveLength(1);
    expect(
      within(rowFor("parent")).getByRole("img", { name: "Unread activity" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand child Sessions of Parent",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Open Session Child/ }),
    );
    expect(onSelectThread).toHaveBeenCalledWith("child");
    rerender({ selectedThreadId: "child" });
    expect(screen.queryByRole("img", { name: "Unread activity" })).toBeNull();
  });

  it("says nothing when no visit was ever recorded", () => {
    renderTree(threads);
    expect(screen.queryByRole("img", { name: "Unread activity" })).toBeNull();
  });
});

describe("search", () => {
  it("keeps the ancestors of a matching child even when collapsed", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ collapsed: ["parent"], seen: {} }),
    );
    __resetSessionTreeStoreForTests();
    renderTree(
      [
        makeThread({ id: "parent", title: "Parent plan" }),
        makeThread({
          id: "child",
          title: "Needle in the haystack",
          parentThreadId: "parent",
        }),
        makeThread({ id: "elsewhere", title: "Unrelated" }),
      ],
      { query: "needle" },
    );

    expect(screen.getAllByRole("treeitem")).toHaveLength(2);
    expect(rowFor("parent").getAttribute("aria-expanded")).toBe("true");
    expect(rowFor("child")).toBeTruthy();
  });

  it("reports no matches instead of an empty tree", () => {
    renderTree([makeThread({ id: "only", title: "Only" })], {
      query: "nothing-like-this",
    });
    expect(screen.queryAllByRole("treeitem")).toHaveLength(0);
    expect(screen.getByText("No matching Sessions")).toBeTruthy();
  });
});

describe("keyboard flow", () => {
  const threads = [
    makeThread({ id: "parent", title: "Parent" }),
    makeThread({
      id: "newer",
      title: "Newer child",
      parentThreadId: "parent",
      updatedAt: "2026-07-16T02:00:00Z",
    }),
    makeThread({
      id: "older",
      title: "Older child",
      parentThreadId: "parent",
      updatedAt: "2026-07-16T01:00:00Z",
    }),
  ];

  it("keeps the roving entry stop when a descendant Session button receives focus", () => {
    renderTree(threads, { selectedThreadId: "older" });
    expect(rowFor("older").tabIndex).toBe(0);

    const openNewer = screen.getByRole("button", {
      name: "Open Session Newer child, Idle",
    });
    openNewer.focus();

    expect(document.activeElement).toBe(openNewer);
    expect(rowFor("newer").tabIndex).toBe(-1);
    expect(rowFor("older").tabIndex).toBe(0);
  });

  it("moves with arrows, opens and closes branches, and opens on Enter", () => {
    const { onSelectThread, rerender } = renderTree(threads);
    const parent = rowFor("parent");
    parent.focus();
    expect(document.activeElement).toBe(parent);

    fireEvent.keyDown(parent, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowFor("newer"));
    fireEvent.keyDown(rowFor("newer"), { key: "End" });
    expect(document.activeElement).toBe(rowFor("older"));

    fireEvent.keyDown(rowFor("older"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(rowFor("parent"));
    fireEvent.keyDown(rowFor("parent"), { key: "ArrowLeft" });
    expect(screen.getAllByRole("treeitem")).toHaveLength(1);
    expect(rowFor("parent").getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(rowFor("parent"), { key: "ArrowRight" });
    expect(screen.getAllByRole("treeitem")).toHaveLength(3);

    fireEvent.keyDown(rowFor("parent"), { key: "Enter" });
    expect(onSelectThread).toHaveBeenCalledWith("parent");
  });
});
