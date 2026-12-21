import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DiffHunk, DiffLine, FileDiff, FileContent } from "../../generated/app-server";
import { initI18n } from "../../app/i18n";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { HunkReview } from "./HunkReview";

initI18n();

function line(
  kind: DiffLine["kind"],
  text: string,
  oldLine: number | null = null,
  newLine: number | null = null,
): DiffLine {
  return { kind, text, oldLine, newLine };
}

function hunk(overrides: Partial<DiffHunk> & Pick<DiffHunk, "lines">): DiffHunk {
  return {
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    heading: "",
    ...overrides,
  };
}

const OLD = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
const NEW = OLD.replace("line 2\n", "LINE 2\n");

const fileA: FileDiff = {
  path: "src/a.ts",
  originalPath: null,
  status: "modified",
  binary: false,
  additions: 1,
  deletions: 1,
  revision: "rev-a",
  hunks: [
    hunk({
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 3,
      lines: [
        line("context", "line 1", 1, 1),
        line("deletion", "line 2", 2, null),
        line("addition", "LINE 2", null, 2),
      ],
    }),
  ],
};

function fileContent(): FileContent {
  return {
    path: fileA.path,
    content: NEW,
    byteSize: NEW.length,
    sha256: "sha",
    lineCount: NEW.split("\n").length,
    truncated: false,
  };
}

function workbench(
  overrides: Partial<CodeWorkbenchController> = {},
): CodeWorkbenchController {
  const controller: CodeWorkbenchController = {
    entries: [],
    entriesTruncated: false,
    git: {
      repositoryRoot: "/workspace",
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      detached: false,
      entries: [],
    },
    diffs: [fileA],
    tests: [],
    lastTestRun: null,
    tabs: [],
    activePath: null,
    file: null,
    draft: "",
    activeTab: null,
    loading: false,
    error: null,
    gitError: null,
    testError: null,
    refresh: vi.fn(async () => undefined),
    openFile: vi.fn(async () => undefined),
    selectTab: vi.fn(),
    closeTab: vi.fn(),
    setDraft: vi.fn(),
    revertDraft: vi.fn(),
    saveFile: vi.fn(async () => undefined),
    runTest: vi.fn(async () => undefined),
    discardChange: vi.fn(async () => undefined),
    applyHunk: vi.fn(async () => undefined),
    readFileForContext: vi.fn(async () => fileContent()),
    createWorktree: vi.fn(async () => undefined),
    resolveWorktree: vi.fn(async () => undefined),
  };
  return Object.assign(controller, overrides);
}

/** jsdom has no ResizeObserver; HunkReview's adaptivity depends on it. */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  private callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    FakeResizeObserver.instances = FakeResizeObserver.instances.filter(
      (candidate) => candidate !== this,
    );
  }

  fire(width: number) {
    this.callback(
      [{ contentRect: { width } } as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
}

function renderReview(controller: CodeWorkbenchController = workbench()) {
  return render(
    <HunkReview
      thread={null}
      trusted
      hasActiveTurn={false}
      workbench={controller}
      onOpenFile={vi.fn()}
      onDiscardFile={vi.fn(async () => undefined)}
    />,
  );
}

function renderedView(): "split" | "unified" {
  const table = document.querySelector("table.diff");
  if (!table) throw new Error("missing diff table");
  if (table.classList.contains("diff-split")) return "split";
  if (table.classList.contains("diff-unified")) return "unified";
  throw new Error("no view class on the diff table");
}

beforeEach(() => {
  localStorage.clear();
  window.innerWidth = 1440;
  FakeResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("HunkReview multibuffer", () => {
  it("defaults from the measured container width, not the window width", () => {
    window.innerWidth = 1440;
    renderReview();
    expect(screen.getByRole("button", { name: "Split" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(renderedView()).toBe("split");

    const observer = FakeResizeObserver.instances[0];
    expect(observer).toBeTruthy();
    act(() => observer.fire(480));

    expect(
      screen.getByRole("button", { name: "Unified" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(renderedView()).toBe("unified");
  });

  it("adapts again once the container grows back past the split threshold", () => {
    window.innerWidth = 320;
    renderReview();
    expect(renderedView()).toBe("unified");

    act(() => FakeResizeObserver.instances[0].fire(900));
    expect(renderedView()).toBe("split");

    act(() => FakeResizeObserver.instances[0].fire(619));
    expect(renderedView()).toBe("unified");

    act(() => FakeResizeObserver.instances[0].fire(620));
    expect(renderedView()).toBe("split");
  });

  it("lets a stored preference override the measured width", () => {
    localStorage.setItem("dirgha.diffView.v1", "split");
    window.innerWidth = 320;
    renderReview();
    act(() => FakeResizeObserver.instances[0].fire(320));
    expect(renderedView()).toBe("split");
    expect(
      screen.getByRole("button", { name: "Split" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("renders an idle surface with no diffs and disabled change navigation", () => {
    renderReview(workbench({ diffs: [] }));

    expect(screen.getByText("0 files · 0 changes")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Next change" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Previous change" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(document.querySelector("[data-file-path]")).toBeNull();
  });

  it("keeps the file header in view when a file body is collapsed", () => {
    renderReview();
    const header = screen.getByRole("button", { name: /src\/a\.ts/ });
    expect(header.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("[data-sticky-file-header]")).toBeTruthy();
    expect(document.querySelector("table.diff")).toBeNull();
  });
});
