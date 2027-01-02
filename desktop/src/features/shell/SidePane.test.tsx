import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  DesktopInspectorTab,
  DesktopSidePaneTab,
} from "../../app/useDesktopUi";
import type { Approval, Item, Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { confirmAction } from "../../platform/confirmAction";
import { FileViewer } from "./FileViewer";
import { PathZoomBar, pathSegments } from "./PathZoomBar";
import { SidePane, childEntriesOf } from "./SidePane";
import type { SidePaneIssue } from "./sidePaneIssues";
import { deriveSidePaneIssues } from "./sidePaneIssues";

vi.mock("../../platform/confirmAction", () => ({
  confirmAction: vi.fn(async () => true),
}));

vi.mock("../workbench/LocalMonacoEditor", () => ({
  default: ({
    value,
    onChange,
  }: {
    value?: string;
    onChange?(value: string | undefined): void;
  }) => (
    <textarea
      aria-label="File editor"
      value={value}
      onChange={(event) => onChange?.(event.target.value)}
    />
  ),
}));

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(cleanup);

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

function entry(path: string, kind: "file" | "directory") {
  return {
    path,
    name: path.split("/").at(-1),
    kind,
    size: 1,
    modifiedAt: null,
    hidden: false,
  };
}

const FILE_CONTENTS: Record<string, string> = {
  "src/App.tsx": "line one\nline two\nline three",
};

function workbenchRuntime() {
  const request = vi.fn(
    async (method: string, params: { path?: string }) => {
      switch (method) {
        case "file/list":
          return {
            entries: [
              entry("README.md", "file"),
              entry("src", "directory"),
              entry("src/App.tsx", "file"),
              entry("src/features", "directory"),
              entry("src/features/shell", "directory"),
              entry("src/features/shell/SidePane.tsx", "file"),
            ],
            truncated: false,
          };
        case "git/status":
          return { status: null };
        case "git/diff":
          return { files: [] };
        case "test/discover":
          return { commands: [] };
        case "file/read":
          return {
            file: {
              path: params.path,
              content: FILE_CONTENTS[params.path ?? ""] ?? `content of ${params.path}`,
              byteSize: 1,
              sha256: "sha",
              lineCount: 1,
              truncated: false,
            },
          };
        default:
          throw new Error(method);
      }
    },
  );
  return { request, runtime: { request } as unknown as ClientRuntime };
}

function Harness({
  runtime,
  issues = [],
  initialTab,
  initialInspectorTab,
  fileOpenRequest = null,
  onFileOpenHandled,
}: {
  runtime: ClientRuntime;
  issues?: SidePaneIssue[];
  initialTab?: DesktopSidePaneTab;
  initialInspectorTab?: DesktopInspectorTab;
  fileOpenRequest?: { path: string; nonce: number } | null;
  onFileOpenHandled?: () => void;
}) {
  const [tab, setTab] = useState<DesktopSidePaneTab>(initialTab ?? "overview");
  const [inspectorTab, setInspectorTab] =
    useState<DesktopInspectorTab>(initialInspectorTab ?? "changes");
  return (
    <SidePane
      runtime={runtime}
      thread={thread}
      trusted
      turns={[]}
      items={[]}
      workflows={[]}
      artifacts={[]}
      selectedItemId={null}
      inspectorTab={inspectorTab}
      onSelectItem={vi.fn()}
      onInspectorTabChange={setInspectorTab}
      onDirtyChange={vi.fn()}
      tab={tab}
      onTabChange={setTab}
      issues={issues}
      onClose={vi.fn()}
      fileOpenRequest={fileOpenRequest}
      onFileOpenHandled={onFileOpenHandled}
    />
  );
}

describe("SidePane tabs", () => {
  it("switches between Overview, Issues and the file tab", async () => {
    const { runtime } = workbenchRuntime();
    render(
      <Harness
        runtime={runtime}
        issues={[
          { id: "item:1", title: "step exploded", tone: "danger" },
        ]}
      />,
    );

    const overview = screen.getByRole("tab", { name: "Overview" });
    const issues = screen.getByRole("tab", { name: /^Issues/ });
    const file = screen.getByRole("tab", { name: "File" });
    expect(overview.getAttribute("aria-selected")).toBe("true");
    expect(issues.textContent).toContain("1");

    fireEvent.click(issues);
    expect(
      screen.getByRole("tab", { name: /^Issues/ }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(screen.getByText("step exploded")).toBeTruthy();
    // The inspector's own tabs are parked with the hidden Overview panel.
    expect(screen.queryByRole("tab", { name: /^changes/ })).toBeNull();

    fireEvent.click(file);
    expect(
      screen.getByRole("tab", { name: "File" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      await screen.findByText("Open a file to view it here."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    expect(screen.getByRole("tab", { name: /^changes/ })).toBeTruthy();
  });

  it("says there are no issues instead of going blank", async () => {
    const { runtime } = workbenchRuntime();
    render(<Harness runtime={runtime} />);
    fireEvent.click(screen.getByRole("tab", { name: "Issues" }));
    expect(await screen.findByText("No issues right now.")).toBeTruthy();
  });

  it("hands the computer-use panel a live savvy/task client", async () => {
    const base = workbenchRuntime();
    const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "savvy/task" && params.op === "health") {
        return { available: true, reason: null, engine: "savvy", version: null };
      }
      if (method === "savvy/task" && params.op === "capabilities") {
        return {
          engine: "savvy",
          version: null,
          dryRunDefault: true,
          taskControl: true,
          approvals: true,
          screenshots: false,
          surfaces: ["desktop", "browser", "terminal", "phone"],
        };
      }
      return (base.request as unknown as (m: string, p: unknown) => Promise<unknown>)(
        method,
        params,
      );
    });
    render(
      <Harness
        runtime={{ request } as unknown as ClientRuntime}
        initialInspectorTab="computer"
      />,
    );
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("savvy/task", { op: "health" }),
    );
    expect(
      await screen.findByText("Dirgha Computer Use engine available"),
    ).toBeTruthy();
  });
});

describe("SidePane palette file open", () => {
  it("opens a requested file in the workbench and switches to the File tab", async () => {
    const { runtime, request } = workbenchRuntime();
    const onFileOpenHandled = vi.fn();
    render(
      <Harness
        runtime={runtime}
        fileOpenRequest={{ path: "src/App.tsx", nonce: 1 }}
        onFileOpenHandled={onFileOpenHandled}
      />,
    );
    await waitFor(() =>
      expect(
        request.mock.calls.some(
          ([method, params]) =>
            method === "file/read" &&
            (params as { path?: string }).path === "src/App.tsx",
        ),
      ).toBe(true),
    );
    expect(
      screen.getByRole("tab", { name: "App.tsx" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(await screen.findByText("line two")).toBeTruthy();
    expect(onFileOpenHandled).toHaveBeenCalled();
  });
});

describe("SidePane unsaved draft guard", () => {
  it("asks before opening another file over a dirty draft", async () => {
    const { runtime, request } = workbenchRuntime();
    const viewerText = (path: string) =>
      document.querySelector(`[data-file-viewer="${path}"]`)?.textContent ?? "";
    const { rerender } = render(
      <Harness
        runtime={runtime}
        fileOpenRequest={{ path: "src/App.tsx", nonce: 1 }}
      />,
    );
    expect(await screen.findByText("line two")).toBeTruthy();

    // The Overview editor shares the workbench draft, so typing there leaves
    // the draft dirty for every other way of opening a file.
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    fireEvent.click(screen.getByRole("tab", { name: /^files/ }));
    const editor = await screen.findByLabelText("File editor");
    fireEvent.change(editor, { target: { value: "unsaved change" } });
    expect((editor as HTMLTextAreaElement).value).toBe("unsaved change");

    vi.mocked(confirmAction).mockResolvedValueOnce(false);
    rerender(
      <Harness
        runtime={runtime}
        fileOpenRequest={{ path: "README.md", nonce: 2 }}
      />,
    );
    await waitFor(() => expect(confirmAction).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("tab", { name: "App.tsx" }));
    expect(
      request.mock.calls.some(
        ([method, params]) =>
          method === "file/read" &&
          (params as { path?: string }).path === "README.md",
      ),
    ).toBe(false);
    expect(viewerText("src/App.tsx")).toContain("unsaved change");

    vi.mocked(confirmAction).mockResolvedValueOnce(true);
    rerender(
      <Harness
        runtime={runtime}
        fileOpenRequest={{ path: "README.md", nonce: 3 }}
      />,
    );
    await waitFor(() =>
      expect(viewerText("README.md")).toContain("content of README.md"),
    );
    expect(confirmAction).toHaveBeenCalledTimes(2);
  });
});

describe("SidePane browser mode", () => {
  it("zooms the path bar into folders and opens files into the viewer", async () => {
    const { runtime, request } = workbenchRuntime();
    render(<Harness runtime={runtime} initialTab="file" />);

    // Root contents: the folder first, then the top-level file.
    const src = await screen.findByRole("button", { name: "src" });
    expect(screen.getByRole("button", { name: "README.md" })).toBeTruthy();
    fireEvent.click(src);

    // Zoomed into src: the breadcrumb's src crumb is current, and the
    // folder's own entries replace the root entries.
    const crumb = await screen.findByRole("button", { name: "src" });
    expect(crumb.getAttribute("aria-current")).toBe("location");
    expect(screen.queryByRole("button", { name: "README.md" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "App.tsx" }));
    await waitFor(() =>
      expect(
        request.mock.calls.some(
          ([method, params]) =>
            method === "file/read" &&
            (params as { path?: string }).path === "src/App.tsx",
        ),
      ).toBe(true),
    );
    expect(await screen.findByText("line two")).toBeTruthy();
    // The file tab now names the open file.
    expect(screen.getByRole("tab", { name: "App.tsx" })).toBeTruthy();

    // The Workspace crumb zooms all the way back out.
    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    expect(await screen.findByRole("button", { name: "README.md" })).toBeTruthy();
  });
});

describe("FileViewer", () => {
  it("renders a gutter number for every line", () => {
    const { container } = render(
      <FileViewer path="src/App.tsx" content={"alpha\nbeta\ngamma"} />,
    );
    for (const [line, text] of [
      [1, "alpha"],
      [2, "beta"],
      [3, "gamma"],
    ] as const) {
      const row = container.querySelector(`[data-line="${line}"]`);
      expect(row?.textContent).toContain(String(line));
      expect(row?.textContent).toContain(text);
    }
    expect(
      screen.getByRole("region", { name: "src/App.tsx" }),
    ).toBeTruthy();
  });

  it("paints a minimap bar per line with a viewport outline", () => {
    const { container } = render(
      <FileViewer content={"one\ntwo longer line\nthree"} />,
    );
    const minimap = screen.getByRole("img", { name: "File minimap" });
    expect(minimap.querySelectorAll("[data-minimap-line]")).toHaveLength(3);
    expect(
      container.querySelector("[data-minimap-viewport]"),
    ).not.toBeNull();
  });

  it("jumps the code to the clicked minimap line", () => {
    render(<FileViewer path="src/App.tsx" content={"a\nb\nc\nd\ne"} />);
    const minimap = screen.getByRole("img", { name: "File minimap" });
    vi.spyOn(minimap, "getBoundingClientRect").mockReturnValue({
      top: 0,
      height: 100,
      bottom: 100,
      left: 0,
      right: 64,
      width: 64,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect);
    fireEvent.click(minimap, { clientY: 90 });
    const code = screen.getByRole("region", { name: "src/App.tsx" });
    expect(code.scrollTop).toBeGreaterThan(0);
  });
});

describe("PathZoomBar helpers", () => {
  it("splits absolute, drive and relative paths into crumbs", () => {
    expect(pathSegments("/repo/src/App.tsx").map((s) => s.path)).toEqual([
      "/",
      "/repo",
      "/repo/src",
      "/repo/src/App.tsx",
    ]);
    expect(pathSegments("C:\\repo\\src").map((s) => s.label)).toEqual([
      "C:",
      "repo",
      "src",
    ]);
    expect(pathSegments("src/App.tsx").map((s) => s.path)).toEqual([
      "src",
      "src/App.tsx",
    ]);
    expect(pathSegments("")).toEqual([]);
  });

  it("lists only the direct children of the zoomed path", () => {
    const entries = [
      entry("README.md", "file"),
      entry("src/App.tsx", "file"),
      entry("src/features/shell/SidePane.tsx", "file"),
    ] as never[];
    expect(childEntriesOf(entries, "").map((e) => e.path)).toEqual([
      "src",
      "README.md",
    ]);
    expect(childEntriesOf(entries, "src").map((e) => e.path)).toEqual([
      "src/features",
      "src/App.tsx",
    ]);
    expect(childEntriesOf(entries, "src/App.tsx")).toEqual([]);
  });

  it("renders crumbs that navigate on click", () => {
    const onNavigate = vi.fn();
    render(<PathZoomBar path="src/App.tsx" onNavigate={onNavigate} />);
    fireEvent.click(screen.getByRole("button", { name: "src" }));
    expect(onNavigate).toHaveBeenCalledWith("src");
    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
    expect(onNavigate).toHaveBeenCalledWith("");
  });
});

describe("deriveSidePaneIssues", () => {
  it("collects failed steps and pending approvals only", () => {
    const item = (status: Item["status"]): Item =>
      ({
        id: `item-${status}`,
        status,
        summary: `summary ${status}`,
        kind: "tool_call",
      }) as Item;
    const approval = (status: Approval["status"]): Approval =>
      ({ id: `ap-${status}`, status, category: "command" }) as Approval;

    const issues = deriveSidePaneIssues(
      [item("failed"), item("completed")],
      [approval("pending"), approval("approved_once")],
      "Approval pending",
    );
    expect(issues).toEqual([
      {
        id: "item:item-failed",
        title: "summary failed",
        detail: "tool_call",
        tone: "danger",
      },
      {
        id: "approval:ap-pending",
        title: "Approval pending",
        detail: "command",
        tone: "attention",
      },
    ]);
  });
});

describe("SidePane in zh-CN", () => {
  it("localizes the tab labels and the minimap", async () => {
    // zh-CN ships as its own chunk: the switch resolves only after the table
    // is registered, so the first render already sees Chinese.
    await __setLocaleForTests("zh-CN");
    const { runtime } = workbenchRuntime();
    render(<Harness runtime={runtime} />);
    expect(screen.getByRole("tab", { name: "概览" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "问题" })).toBeTruthy();

    cleanup();
    render(<FileViewer content="一行" />);
    expect(screen.getByRole("img", { name: "文件缩略图" })).toBeTruthy();
  });
});
