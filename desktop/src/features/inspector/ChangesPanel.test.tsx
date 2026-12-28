import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DiffHunk, DiffLine, FileContent, FileDiff } from "../../generated/app-server";
import { initI18n } from "../../app/i18n";
import { confirmAction } from "../../platform/confirmAction";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { ChangesPanel } from "./ChangesPanel";

initI18n();

vi.mock("../../platform/confirmAction", () => ({
  confirmAction: vi.fn(async () => true),
}));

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
const NEW = OLD.replace("line 2\n", "LINE 2\n").replace("line 10\n", "LINE 10\n");

const fileA: FileDiff = {
  path: "src/a.ts",
  originalPath: null,
  status: "modified",
  binary: false,
  additions: 2,
  deletions: 2,
  revision: "rev-a",
  hunks: [
    hunk({
      oldStart: 1,
      oldLines: 4,
      newStart: 1,
      newLines: 4,
      heading: "first",
      lines: [
        line("context", "line 1", 1, 1),
        line("deletion", "line 2", 2, null),
        line("addition", "LINE 2", null, 2),
        line("context", "line 3", 3, 3),
        line("context", "line 4", 4, 4),
      ],
    }),
    hunk({
      oldStart: 9,
      oldLines: 3,
      newStart: 9,
      newLines: 3,
      heading: "second",
      lines: [
        line("context", "line 9", 9, 9),
        line("deletion", "line 10", 10, null),
        line("addition", "LINE 10", null, 10),
        line("context", "line 11", 11, 11),
      ],
    }),
  ],
};

const fileB: FileDiff = {
  path: "src/b.ts",
  originalPath: null,
  status: "added",
  binary: false,
  additions: 1,
  deletions: 0,
  revision: "rev-b",
  hunks: [
    hunk({
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      heading: "new file",
      lines: [line("addition", "export const b = 1;", null, 1)],
    }),
  ],
};

function fileContent(path: string, truncated = false): FileContent {
  return {
    path,
    content: NEW,
    byteSize: NEW.length,
    sha256: "sha",
    lineCount: NEW.split("\n").length,
    truncated,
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
    diffs: [fileA, fileB],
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
    readFileForContext: vi.fn(async (path: string) => fileContent(path)),
    createWorktree: vi.fn(async () => undefined),
    resolveWorktree: vi.fn(async () => undefined),
  };
  return Object.assign(controller, overrides);
}

function renderPanel(
  controller: CodeWorkbenchController = workbench(),
  props: Partial<{
    trusted: boolean;
    hasActiveTurn: boolean;
  }> = {},
) {
  const onOpenFile = vi.fn();
  const view = render(
    <ChangesPanel
      thread={null}
      trusted={props.trusted ?? true}
      hasActiveTurn={props.hasActiveTurn ?? false}
      workbench={controller}
      onOpenFile={onOpenFile}
    />,
  );
  return { ...view, controller, onOpenFile };
}

function sectionFor(path: string): HTMLElement {
  const section = document.querySelector<HTMLElement>(
    `[data-file-path="${path}"]`,
  );
  if (!section) throw new Error(`missing section ${path}`);
  return section;
}

/**
 * react-diff-view stamps the selected view on its table (`diff-split` /
 * `diff-unified`), so the toggle can be asserted on rendered output rather
 * than only on `aria-pressed`.
 */
function renderedView(path: string): "split" | "unified" {
  const table = sectionFor(path).querySelector("table.diff");
  if (!table) throw new Error(`missing diff table for ${path}`);
  if (table.classList.contains("diff-split")) return "split";
  if (table.classList.contains("diff-unified")) return "unified";
  throw new Error(`no view class for ${path}`);
}

function hunkButton(
  path: string,
  index: number,
  action: "accept" | "reject",
): HTMLButtonElement {
  const button = sectionFor(path).querySelector<HTMLButtonElement>(
    `button[data-hunk-action="${action}"][data-hunk-index="${index}"]`,
  );
  if (!button) throw new Error(`missing ${action} button ${path}:${index}`);
  return button;
}

beforeEach(() => {
  localStorage.clear();
  window.innerWidth = 1024;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ChangesPanel unified review surface", () => {
  it("renders every changed file in one scrollable multibuffer with sticky headers", () => {
    renderPanel();
    const region = screen.getByRole("region", { name: "Diff review" });
    expect(region.querySelectorAll("[data-file-path]")).toHaveLength(2);
    expect(within(region).getByText("src/a.ts")).toBeTruthy();
    expect(within(region).getByText("src/b.ts")).toBeTruthy();
    expect(
      sectionFor("src/a.ts").querySelector("[data-sticky-file-header]"),
    ).toBeTruthy();
    expect(
      sectionFor("src/b.ts").querySelector("[data-sticky-file-header]"),
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Accept hunk/ })).toHaveLength(3);
  });

  it("collapses and expands a file section from its header", () => {
    renderPanel();
    const headerA = within(sectionFor("src/a.ts")).getByRole("button", {
      name: /src\/a\.ts/,
    });
    expect(headerA.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(sectionFor("src/a.ts")).getAllByRole("button", { name: /hunk/ }),
    ).toHaveLength(4);

    fireEvent.click(headerA);
    expect(headerA.getAttribute("aria-expanded")).toBe("false");
    expect(
      within(sectionFor("src/a.ts")).queryAllByRole("button", { name: /hunk/ }),
    ).toHaveLength(0);
    expect(
      within(sectionFor("src/b.ts")).getAllByRole("button", { name: /hunk/ }),
    ).toHaveLength(2);

    fireEvent.click(headerA);
    expect(headerA.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(sectionFor("src/a.ts")).getAllByRole("button", { name: /hunk/ }),
    ).toHaveLength(4);
  });

  it("runs per-hunk accept and reject through the unified tab", async () => {
    const controller = workbench();
    renderPanel(controller);
    const sectionA = sectionFor("src/a.ts");
    fireEvent.click(
      within(sectionA)
        .getAllByRole("button", { name: /Accept hunk/ })
        .find((button) => button.getAttribute("data-hunk-index") === "1")!,
    );
    await waitFor(() =>
      expect(controller.applyHunk).toHaveBeenCalledWith(fileA, 1, "accept"),
    );
    fireEvent.click(
      within(sectionA)
        .getAllByRole("button", { name: /Reject hunk/ })
        .find((button) => button.getAttribute("data-hunk-index") === "0")!,
    );
    await waitFor(() =>
      expect(controller.applyHunk).toHaveBeenCalledWith(fileA, 0, "reject"),
    );
    const sectionB = sectionFor("src/b.ts");
    fireEvent.click(
      within(sectionB).getByRole("button", { name: /Accept hunk/ }),
    );
    await waitFor(() =>
      expect(controller.applyHunk).toHaveBeenCalledWith(fileB, 0, "accept"),
    );
  });

  it("disables hunk actions when untrusted, active, loading, or binary", () => {
    const { rerender, unmount } = renderPanel(workbench(), { trusted: false });
    for (const button of screen.getAllByRole("button", { name: /hunk/ })) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }

    rerender(
      <ChangesPanel
        thread={null}
        trusted
        hasActiveTurn
        workbench={workbench()}
        onOpenFile={vi.fn()}
      />,
    );
    expect(
      (screen.getAllByRole("button", { name: /Accept hunk/ })[0] as HTMLButtonElement).disabled,
    ).toBe(true);

    rerender(
      <ChangesPanel
        thread={null}
        trusted
        hasActiveTurn={false}
        workbench={workbench({ loading: true })}
        onOpenFile={vi.fn()}
      />,
    );
    expect(
      (screen.getAllByRole("button", { name: /Accept hunk/ })[0] as HTMLButtonElement).disabled,
    ).toBe(true);

    unmount();
    const binaryFile: FileDiff = { ...fileA, path: "image.png", binary: true, hunks: [] };
    renderPanel(workbench({ diffs: [binaryFile] }));
    expect(screen.getByText("Binary file changed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Accept hunk/ })).toBeNull();
  });

  it("toggles split/unified view and persists the choice", () => {
    const { unmount } = renderPanel();
    const split = screen.getByRole("button", { name: "Split" });
    const unified = screen.getByRole("button", { name: "Unified" });
    expect(split.getAttribute("aria-pressed")).toBe("true");
    expect(unified.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(unified);
    expect(unified.getAttribute("aria-pressed")).toBe("true");
    expect(split.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("dirgha.diffView.v1")).toBe("unified");

    unmount();
    renderPanel();
    expect(screen.getByRole("button", { name: "Unified" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("defaults to unified in a narrow container and adapts across 320/768/1440 widths", () => {
    for (const width of [320, 768, 1440]) {
      window.innerWidth = width;
      localStorage.clear();
      const view = renderPanel();
      const split = screen.getByRole("button", { name: "Split" });
      const unified = screen.getByRole("button", { name: "Unified" });
      expect(split.getAttribute("aria-pressed")).toBe(width >= 620 ? "true" : "false");
      expect(unified.getAttribute("aria-pressed")).toBe(width >= 620 ? "false" : "true");
      expect(screen.getByRole("region", { name: "Diff review" })).toBeTruthy();
      expect(sectionFor("src/a.ts")).toBeTruthy();
      expect(sectionFor("src/b.ts")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Next change" })).toBeTruthy();
      view.unmount();
    }
  });

  it("navigates changes globally with Next/Previous and n/p/j/k", async () => {
    const { unmount } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Next change" }));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/a.ts:0",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Next change" }));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/a.ts:1",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Next change" }));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/b.ts:0",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Previous change" }));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/a.ts:1",
      ),
    );

    fireEvent.keyDown(window, { key: "n" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/b.ts:0",
      ),
    );
    fireEvent.keyDown(window, { key: "p" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/a.ts:1",
      ),
    );

    // Navigating into a collapsed file expands it before focusing.
    fireEvent.click(
      within(sectionFor("src/b.ts")).getByRole("button", { name: /src\/b\.ts/ }),
    );
    fireEvent.keyDown(window, { key: "n" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/b.ts:0",
      ),
    );
    expect(
      within(sectionFor("src/b.ts")).getByRole("button", { name: /src\/b\.ts/ }).getAttribute(
        "aria-expanded",
      ),
    ).toBe("true");
    unmount();
  });

  it("supports j/k/a/r and [/] keyboard navigation across files", async () => {
    const controller = workbench();
    renderPanel(controller);

    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-widget")).toBe("0"),
    );
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-widget")).toBe("1"),
    );
    fireEvent.keyDown(window, { key: "k" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-widget")).toBe("0"),
    );

    fireEvent.keyDown(window, { key: "a" });
    await waitFor(() =>
      expect(controller.applyHunk).toHaveBeenCalledWith(fileA, 0, "accept"),
    );
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-widget")).toBe("1"),
    );
    fireEvent.keyDown(window, { key: "r" });
    await waitFor(() =>
      expect(controller.applyHunk).toHaveBeenCalledWith(fileA, 1, "reject"),
    );

    fireEvent.keyDown(window, { key: "]" });
    expect(document.activeElement?.getAttribute("data-file-header")).toBe(
      "src/b.ts",
    );
    fireEvent.keyDown(window, { key: "[" });
    expect(document.activeElement?.getAttribute("data-file-header")).toBe(
      "src/a.ts",
    );
  });

  it("toggles collapse with c and restores focus on Escape", async () => {
    renderPanel();
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/a.ts:0",
      ),
    );
    fireEvent.keyDown(window, { key: "c" });
    await waitFor(() =>
      expect(
        within(sectionFor("src/a.ts")).getByRole("button", { name: /src\/a\.ts/ }).getAttribute(
          "aria-expanded",
        ),
      ).toBe("false"),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement?.getAttribute("data-file-header")).toBe(
      "src/a.ts",
    );
  });

  it("ignores shortcuts while typing or when a dialog is open", () => {
    const controller = workbench();
    renderPanel(controller);
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    fireEvent.keyDown(input, { key: "r" });
    expect(controller.applyHunk).not.toHaveBeenCalled();

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    fireEvent.keyDown(window, { key: "a" });
    expect(controller.applyHunk).not.toHaveBeenCalled();
    dialog.remove();
    input.remove();
  });

  it("expands context through file/read and reports truncated reads", async () => {
    const controller = workbench();
    const { unmount } = renderPanel(controller);
    const sectionA = sectionFor("src/a.ts");
    fireEvent.click(
      within(sectionA).getByRole("button", { name: "Show more context" }),
    );
    await waitFor(() =>
      expect(controller.readFileForContext).toHaveBeenCalledWith("src/a.ts"),
    );
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Context expanded to 10 lines",
      ),
    );
    expect(screen.getAllByText("line 5").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /Accept hunk/ })).toHaveLength(3);
    unmount();

    const truncated = workbench({
      readFileForContext: vi.fn(async (path: string) => fileContent(path, true)),
    });
    renderPanel(truncated);
    const truncatedA = sectionFor("src/a.ts");
    fireEvent.click(
      within(truncatedA).getByRole("button", { name: "Show more context" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("too large"),
    );
    expect(
      (within(truncatedA).getByRole("button", {
        name: "Show more context",
      }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("announces accepted/rejected actions and errors through aria-live", async () => {
    const controller = workbench();
    const { rerender } = renderPanel(controller);
    fireEvent.click(
      within(sectionFor("src/a.ts"))
        .getAllByRole("button", { name: /Accept hunk/ })
        .find((button) => button.getAttribute("data-hunk-index") === "0")!,
    );
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Hunk 1 accepted"),
    );

    rerender(
      <ChangesPanel
        thread={null}
        trusted
        hasActiveTurn={false}
        workbench={workbench({ error: "hunk no longer matches the file" })}
        onOpenFile={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "hunk no longer matches the file",
      ),
    );
  });

  it("confirms discard through confirmAction", async () => {
    const controller = workbench();
    vi.mocked(confirmAction).mockResolvedValueOnce(false);
    renderPanel(controller);
    const discardA = () =>
      within(sectionFor("src/a.ts")).getByRole("button", { name: "Discard file" });
    fireEvent.click(discardA());
    await waitFor(() => expect(confirmAction).toHaveBeenCalledTimes(1));
    expect(controller.discardChange).not.toHaveBeenCalled();

    vi.mocked(confirmAction).mockResolvedValueOnce(true);
    fireEvent.click(discardA());
    await waitFor(() =>
      expect(controller.discardChange).toHaveBeenCalledWith(fileA),
    );
  });
});

describe("ChangesPanel split/unified rendering and hunk edge cases", () => {
  it("renders every file in the selected view, not just a pressed toggle", () => {
    renderPanel();

    expect(renderedView("src/a.ts")).toBe("split");
    expect(renderedView("src/b.ts")).toBe("split");

    fireEvent.click(screen.getByRole("button", { name: "Unified" }));
    expect(renderedView("src/a.ts")).toBe("unified");
    expect(renderedView("src/b.ts")).toBe("unified");

    fireEvent.click(screen.getByRole("button", { name: "Split" }));
    expect(renderedView("src/a.ts")).toBe("split");
    expect(renderedView("src/b.ts")).toBe("split");
  });

  it("keeps the reviewer's hunk focused when the view mode changes", async () => {
    renderPanel();
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/a.ts:0",
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Unified" }));
    await waitFor(() => expect(renderedView("src/a.ts")).toBe("unified"));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/a.ts:0",
      ),
    );

    // Re-toggling keeps focus on the same change instead of dropping to body.
    fireEvent.click(screen.getByRole("button", { name: "Split" }));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/a.ts:0",
      ),
    );
  });

  it("honours a stored view choice over the width default", () => {
    window.innerWidth = 320;
    localStorage.setItem("dirgha.diffView.v1", "split");
    const narrow = renderPanel();
    expect(
      screen.getByRole("button", { name: "Split" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(renderedView("src/a.ts")).toBe("split");
    narrow.unmount();

    window.innerWidth = 1440;
    localStorage.setItem("dirgha.diffView.v1", "unified");
    renderPanel();
    expect(
      screen
        .getByRole("button", { name: "Unified" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(renderedView("src/a.ts")).toBe("unified");
  });

  it("counts files and reviewable changes, excluding binary and meta-only hunks", () => {
    const metaOnly: FileDiff = {
      ...fileA,
      path: "src/renamed.ts",
      status: "renamed",
      originalPath: "src/old.ts",
      hunks: [hunk({ heading: "rename", lines: [line("meta", "rename only")] })],
    };
    const binary: FileDiff = {
      ...fileA,
      path: "assets/logo.png",
      binary: true,
      hunks: [],
    };

    renderPanel(workbench({ diffs: [fileA, fileB, metaOnly, binary] }));

    expect(screen.getByText("4 files · 3 changes")).toBeTruthy();
    expect(renderedView("src/a.ts")).toBe("split");
    expect(screen.getByText("Binary file changed")).toBeTruthy();
  });

  it("leaves meta-only hunks unreviewable and skips them in navigation", async () => {
    const mixed: FileDiff = {
      ...fileA,
      path: "src/renamed.ts",
      status: "renamed",
      hunks: [
        hunk({ heading: "rename", lines: [line("meta", "rename only")] }),
        fileA.hunks[0],
      ],
    };

    renderPanel(workbench({ diffs: [mixed] }));

    expect(hunkButton("src/renamed.ts", 0, "accept").disabled).toBe(true);
    expect(hunkButton("src/renamed.ts", 0, "reject").disabled).toBe(true);
    expect(hunkButton("src/renamed.ts", 1, "accept").disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Next change" }));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-hunk-key")).toBe(
        "src/renamed.ts:1",
      ),
    );
  });

  it("disables hunk actions for a deleted file but still lists it", () => {
    const deleted: FileDiff = {
      ...fileA,
      path: "src/gone.ts",
      status: "deleted",
      additions: 0,
    };

    renderPanel(workbench({ diffs: [deleted] }));

    expect(within(sectionFor("src/gone.ts")).getByText("src/gone.ts")).toBeTruthy();
    expect(sectionFor("src/gone.ts").textContent).toContain("deleted");
    for (const action of ["accept", "reject"] as const) {
      expect(hunkButton("src/gone.ts", 0, action).disabled).toBe(true);
      expect(hunkButton("src/gone.ts", 1, action).disabled).toBe(true);
    }
  });

  it("shows a busy hunk while its action is in flight and ignores a second action", async () => {
    let settle: (() => void) | undefined;
    const applyHunk = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    const controller = workbench({ applyHunk });
    renderPanel(controller);

    fireEvent.click(hunkButton("src/a.ts", 0, "accept"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Accepting hunk 1…"),
    );

    const accept = hunkButton("src/a.ts", 0, "accept");
    expect(accept.disabled).toBe(true);
    expect(accept.textContent).toBe("Working…");
    expect(hunkButton("src/a.ts", 0, "reject").disabled).toBe(true);
    // Only the hunk being applied is busy; the rest of the surface still works.
    expect(hunkButton("src/a.ts", 1, "accept").disabled).toBe(false);
    expect(hunkButton("src/b.ts", 0, "accept").disabled).toBe(false);

    // A second action while the first is in flight is dropped, not queued.
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.click(hunkButton("src/a.ts", 1, "accept"));
    expect(applyHunk).toHaveBeenCalledTimes(1);

    await act(async () => {
      settle?.();
    });
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Hunk 1 accepted"),
    );
    expect(hunkButton("src/a.ts", 0, "accept").disabled).toBe(false);
  });

  it("turns raw git stderr into a sentence with a next step", () => {
    renderPanel(
      workbench({
        git: null,
        gitError:
          "fatal: not a git repository (or any parent up to mount point /) Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
      }),
    );
    expect(
      screen.getByText(
        "This folder isn't a Git repository yet. Run `git init` in it, then Refresh.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/GIT_DISCOVERY_ACROSS_FILESYSTEM/)).toBeNull();
  });
});
