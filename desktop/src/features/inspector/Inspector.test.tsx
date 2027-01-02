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

import type { FileDiff, Item, Thread } from "../../generated/app-server";
import type { DesktopInspectorTab } from "../../app/useDesktopUi";
import type { ClientRuntime } from "../../rpc/contracts";
import { DetailsPanel } from "./DetailsPanel";
import { Inspector } from "./Inspector";

vi.mock("../browser/BrowserUsePanel", () => ({
  BrowserUsePanel: () => <div data-testid="browser-use-panel" />,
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
  const request = vi.fn(async (method: string, params: { path?: string }) => {
    switch (method) {
      case "file/list":
        return {
          entries: [
            {
              path: "main.ts",
              name: "main.ts",
              kind: "file",
              size: 1,
              modifiedAt: null,
              hidden: false,
            },
          ],
          truncated: false,
        };
      case "git/status":
        return { status: null };
      case "git/diff":
        return { files: [diff("main.ts"), diff("other.ts")] };
      case "test/discover":
        return { commands: [] };
      case "file/read":
        return {
          file: {
            path: params.path,
            content: `saved ${params.path}`,
            byteSize: 1,
            sha256: "sha",
            lineCount: 1,
            truncated: false,
          },
        };
      default:
        throw new Error(method);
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function gatedStep(payload: Item["payload"]): Item {
  return {
    id: "item-1",
    threadId: thread.id,
    turnId: "turn-1",
    ordinal: 1,
    kind: "tool_call",
    status: "completed",
    summary: "call an unknown MCP tool",
    payload,
    createdAt: "2026-12-03T10:00:00Z",
    updatedAt: "2026-12-03T10:00:01Z",
  };
}

/**
 * The review surface lists one section per changed file, so "Open in editor"
 * appears once per file: the query must be scoped to the section for the path
 * under test, or it matches several files' actions.
 */
async function clickOpenInEditor(path: string) {
  const section = await waitFor(() => {
    const found = document.querySelector<HTMLElement>(
      `[data-file-path="${path}"]`,
    );
    expect(found).not.toBeNull();
    return found as HTMLElement;
  }, { timeout: 15000 });
  fireEvent.click(
    within(section).getByRole("button", { name: "Open in editor" }),
  );
}

describe("Inspector", () => {
  it("mounts one browser panel for the browser tab", async () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} initialTab="browser" />);
    expect(await screen.findAllByTestId("browser-use-panel")).toHaveLength(1);
  });

  it("keeps an unsaved draft in its own tab when another change opens", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { request, runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} />);

    const filesTree = await screen.findByLabelText("Workspace files");
    fireEvent.click(within(filesTree).getByRole("button", { name: "main.ts" }));
    const editor = (await screen.findByLabelText(
      "File editor",
    )) as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("saved main.ts"));
    fireEvent.change(editor, { target: { value: "my edit" } });

    // The open file itself: back to its tab and draft.
    fireEvent.click(screen.getByRole("tab", { name: /changes/ }));
    await clickOpenInEditor("main.ts");
    expect(
      ((await screen.findByLabelText("File editor")) as HTMLTextAreaElement)
        .value,
    ).toBe("my edit");
    expect(confirm).not.toHaveBeenCalled();

    // Another file opens its own tab and leaves the first draft intact.
    fireEvent.click(screen.getByRole("tab", { name: /changes/ }));
    await clickOpenInEditor("other.ts");
    await waitFor(() =>
      expect(
        ((screen.getByLabelText("File editor")) as HTMLTextAreaElement).value,
      ).toBe("saved other.ts"),
    );
    expect(confirm).not.toHaveBeenCalled();
    const editorTabs = screen.getByRole("tablist", { name: "Open files" });
    expect(within(editorTabs).getAllByRole("tab")).toHaveLength(2);
    fireEvent.click(within(editorTabs).getByRole("tab", { name: /main\.ts/ }));
    expect(
      ((await screen.findByLabelText("File editor")) as HTMLTextAreaElement)
        .value,
    ).toBe("my edit");
    expect(
      request.mock.calls.filter(([method]) => method === "file/read"),
    ).toHaveLength(2);
  });

  it("shows only the selected tab after leaving Artifacts", async () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} initialTab="artifacts" />);
    const artifactsEmpty = "Verified workflow outputs will appear here.";
    expect(screen.getByText(artifactsEmpty)).toBeTruthy();

    for (const name of [/^files/, /^verify/, /^tests/, /^terminal/, /^details/, /^changes/]) {
      fireEvent.click(screen.getByRole("tab", { name }));
      await waitFor(() =>
        expect(screen.getByRole("tab", { name }).getAttribute("aria-selected")).toBe("true"),
      );
      expect(screen.queryByText(artifactsEmpty)).toBeNull();
    }

    fireEvent.click(screen.getByRole("tab", { name: /^artifacts/ }));
    expect(screen.getAllByText(artifactsEmpty)).toHaveLength(1);
  });

  it("opens inline chat from the file editor and dismisses it with Escape", async () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} />);
    const filesTree = await screen.findByLabelText("Workspace files");
    fireEvent.click(within(filesTree).getByRole("button", { name: "main.ts" }));
    const editor = await screen.findByLabelText("File editor");
    editor.focus();
    fireEvent.keyDown(editor, { key: "k", ctrlKey: true });
    expect(
      await screen.findByRole("dialog", { name: "Inline chat" }),
    ).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Inline chat" })).toBeNull(),
    );
  });

  it("puts Verify third, after changes and files", async () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} />);

    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]?.textContent).toContain("changes");
    expect(tabs[1]?.textContent).toContain("files");
    expect(tabs[2]?.textContent?.trim()).toBe("verify");
    expect(tabs[3]?.textContent).toContain("artifacts");

    fireEvent.click(screen.getByRole("tab", { name: /^verify/ }));
    expect(await screen.findByText("Verify a bundle")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Verify bundle" }),
    ).toBeTruthy();
    // The bundle text box is the pane's whole point.
    expect(screen.getByLabelText("Bundle JSON")).toBeTruthy();
  });
});

describe("DetailsPanel", () => {
  it("names an ESCALATE with the gate's own word in the refusal colour", () => {
    render(
      <DetailsPanel
        selected={gatedStep({
          verdict: "ESCALATE",
          reason: "unknown MCP tool",
          approvalStatus: "pending",
        })}
        items={[]}
        folder={null}
        onSelectItem={vi.fn()}
      />,
    );

    expect(screen.getByText("ESCALATE").getAttribute("data-tone")).toBe(
      "forbidden",
    );
    expect(screen.getByText("unknown MCP tool")).toBeTruthy();
    // The symptom BLOCK-1 recorded: a recorded escalation reported as silence.
    expect(screen.queryByText("not recorded for this step")).toBeNull();
  });

  it("still says a gated step with no verdict has none", () => {
    render(
      <DetailsPanel
        selected={gatedStep({ activity: { kind: "run", label: "Run" } })}
        items={[]}
        folder={null}
        onSelectItem={vi.fn()}
      />,
    );

    expect(screen.getByText("not recorded for this step")).toBeTruthy();
  });
});
