import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  Artifact,
  FileDiff,
  Item,
  MemoryEntrySummary,
  Thread,
} from "../../generated/app-server";
import type { DesktopInspectorTab } from "../../app/useDesktopUi";
import type { ClientRuntime } from "../../rpc/contracts";
import { DetailsPanel } from "./DetailsPanel";
import { Inspector } from "./Inspector";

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

const memorySummary: MemoryEntrySummary = {
  id: "prefers-dark",
  type: "user",
  name: "Prefers dark mode",
  description: "Always use dark themes.",
  createdAt: "2026-12-01T09:00:00Z",
  updatedAt: "2026-12-03T10:00:00Z",
};

const otherSummary: MemoryEntrySummary = {
  id: "project-x",
  type: "project",
  name: "Project X launch",
  description: "Launch checklist lives here.",
  createdAt: "2026-12-01T09:00:00Z",
  updatedAt: "2026-12-02T10:00:00Z",
};

function memoryRuntime(
  list: () => Promise<{ entries: MemoryEntrySummary[] }>,
  read?: (id: string) => Promise<{
    entry: MemoryEntrySummary & { body: string };
    truncated: boolean;
  }>,
) {
  const workbench = workbenchRuntime();
  const request = vi.fn(
    async (method: string, params: { id?: string; path?: string }) => {
      if (method === "memory/list") return list();
      if (method === "memory/read") {
        if (!read) throw new Error(method);
        return read(params.id ?? "");
      }
      return workbench.request(method, params);
    },
  );
  return { request, runtime: { request } as unknown as ClientRuntime };
}

const screenshotArtifact: Artifact = {
  id: "artifact-browser-1",
  threadId: thread.id,
  turnId: null,
  workflowRunId: null,
  kind: "screenshot",
  name: "screenshot.png",
  mediaType: "image/png",
  storagePath: "browser/screenshot.png",
  byteSize: 5,
  metadata: {},
  createdAt: "2026-12-03T10:00:00Z",
};

const unrelatedArtifact: Artifact = {
  id: "artifact-chart-1",
  threadId: thread.id,
  turnId: null,
  workflowRunId: null,
  kind: "image",
  name: "chart.png",
  mediaType: "image/png",
  storagePath: "charts/chart.png",
  byteSize: 5,
  metadata: {},
  createdAt: "2026-12-03T10:00:00Z",
};

function browserRuntime() {
  const workbench = workbenchRuntime();
  const request = vi.fn(
    async (
      method: string,
      params: { artifactId?: string; offset?: number; path?: string },
    ) => {
      if (method === "artifact/read") {
        return {
          content: "aGVsbG8=",
          directory: false,
          truncated: false,
          nextOffset: null,
        };
      }
      return workbench.request(method, params);
    },
  );
  return { request, runtime: { request } as unknown as ClientRuntime };
}

function TestInspector({
  runtime,
  artifacts = [],
  initialTab = "files",
  onSendToConversation,
}: {
  runtime: ClientRuntime;
  artifacts?: Artifact[];
  initialTab?: DesktopInspectorTab;
  onSendToConversation?: (capture: Artifact) => void;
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
      artifacts={artifacts}
      selectedItemId={null}
      tab={tab}
      onSelectItem={vi.fn()}
      onTabChange={setTab}
      onDirtyChange={vi.fn()}
      onClose={vi.fn()}
      onSendToConversation={onSendToConversation}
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

describe("Inspector", () => {
  it("keeps an unsaved draft when a change is opened in the editor", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { request, runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} />);

    fireEvent.click(await screen.findByRole("button", { name: /main\.ts/ }));
    const editor = (await screen.findByLabelText(
      "File editor",
    )) as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("saved main.ts"));
    fireEvent.change(editor, { target: { value: "my edit" } });

    // The open file itself: back to its draft, nothing to confirm.
    fireEvent.click(screen.getByRole("tab", { name: /changes/ }));
    fireEvent.click(
      (await screen.findAllByRole("button", { name: "Open in editor" }))[0],
    );
    expect(
      ((await screen.findByLabelText("File editor")) as HTMLTextAreaElement)
        .value,
    ).toBe("my edit");
    expect(confirm).not.toHaveBeenCalled();

    // Another file asks first, and declining keeps the draft.
    fireEvent.click(screen.getByRole("tab", { name: /changes/ }));
    fireEvent.click(
      (await screen.findAllByRole("button", { name: "Open in editor" }))[1],
    );
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(
      ((await screen.findByLabelText("File editor")) as HTMLTextAreaElement)
        .value,
    ).toBe("my edit");
    expect(
      request.mock.calls.filter(([method]) => method === "file/read"),
    ).toHaveLength(1);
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

  it("points Memory at the CLI when the sidecar has no memory method", async () => {
    const { runtime } = memoryRuntime(async () => {
      throw new Error("method not found: memory/list");
    });
    render(<TestInspector runtime={runtime} initialTab="memory" />);

    // An older sidecar cannot read the store, so the tab must not pretend
    // it is empty — it names the CLI command and the on-disk location.
    expect(await screen.findByText(/dirgha memory list/)).toBeTruthy();
    expect(screen.getByText(/source of truth/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    await waitFor(() =>
      expect(
        screen.getByRole("tab", { name: /^terminal/ }).getAttribute("aria-selected"),
      ).toBe("true"),
    );
    expect(screen.queryByText(/dirgha memory list/)).toBeNull();
  });

  it("lists memory entries and shows the selected body read-only", async () => {
    const { request, runtime } = memoryRuntime(
      async () => ({ entries: [memorySummary, otherSummary] }),
      async (id) => ({
        entry: { ...memorySummary, id, body: `Body for ${id}` },
        truncated: false,
      }),
    );
    render(<TestInspector runtime={runtime} initialTab="memory" />);

    expect(await screen.findByText("Prefers dark mode")).toBeTruthy();
    expect(screen.getByText("Always use dark themes.")).toBeTruthy();
    expect(screen.getByText("Project X launch")).toBeTruthy();
    const row = screen.getByRole("button", { name: /Prefers dark mode/ });
    expect(row.textContent).toContain("2026");
    // A real listing replaces both empty shapes: neither the ux6 CLI
    // fallback nor the zero-entry guidance may show.
    expect(screen.queryByText(/dirgha memory list/)).toBeNull();
    expect(screen.queryByText(/dirgha memory add/)).toBeNull();

    fireEvent.click(row);
    expect(await screen.findByText("Body for prefers-dark")).toBeTruthy();
    expect(request).toHaveBeenCalledWith("memory/read", {
      id: "prefers-dark",
    });
  });

  it("shows the zero-entry state only when the store returns none", async () => {
    const { runtime } = memoryRuntime(async () => ({ entries: [] }));
    render(<TestInspector runtime={runtime} initialTab="memory" />);

    expect(await screen.findByText(/dirgha memory add/)).toBeTruthy();
    expect(screen.queryByText(/dirgha memory list/)).toBeNull();
    expect(screen.getByRole("button", { name: "Open terminal" })).toBeTruthy();
  });

  it("offers a retry when reading the memory list fails", async () => {
    let attempts = 0;
    const { runtime } = memoryRuntime(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("sidecar exploded");
      return { entries: [memorySummary] };
    });
    render(<TestInspector runtime={runtime} initialTab="memory" />);

    expect(
      await screen.findByText(/Couldn't read memory from the app server/),
    ).toBeTruthy();
    expect(screen.getByText(/sidecar exploded/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Prefers dark mode")).toBeTruthy();
  });

  it("shows Browser guidance and a disabled takeover with no captures", async () => {
    const { runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} initialTab="browser" />);

    const tabs = screen.getAllByRole("tab");
    expect(
      screen.getByRole("tab", { name: /^browser/ }).getAttribute("aria-selected"),
    ).toBe("true");
    // Browser sits immediately after Preview, like the other top-level tabs.
    const labels = tabs.map((tab) => tab.textContent?.trim());
    expect(labels.indexOf("browser")).toBe(labels.indexOf("preview") + 1);

    expect(
      await screen.findByText(/dirgha browser <url> --screenshot <path>/),
    ).toBeTruthy();
    expect(screen.getByText(/Lokahi-gated/)).toBeTruthy();
    expect(screen.getByText(/captures saved as artifacts in this thread appear here/)).toBeTruthy();

    const takeover = screen.getByRole("button", {
      name: "Take over live session",
    }) as HTMLButtonElement;
    expect(takeover.disabled).toBe(true);
    expect(screen.getByText(/not wired yet/)).toBeTruthy();
    expect(screen.getByText(/CLI drives the session/)).toBeTruthy();
  });

  it("lists a screenshot artifact and previews it when selected", async () => {
    const { request, runtime } = browserRuntime();
    render(
      <TestInspector
        runtime={runtime}
        artifacts={[screenshotArtifact, unrelatedArtifact]}
        initialTab="browser"
      />,
    );

    const row = await screen.findByRole("button", { name: /screenshot\.png/ });
    expect(row.textContent).toContain("2026");
    // A generic image with no browser/screenshot signal is not a capture.
    expect(screen.queryByRole("button", { name: /chart\.png/ })).toBeNull();
    expect(screen.queryByText(/dirgha browser <url>/)).toBeNull();

    fireEvent.click(row);
    expect(await screen.findByAltText("screenshot.png")).toBeTruthy();
    expect(request).toHaveBeenCalledWith("artifact/read", {
      artifactId: "artifact-browser-1",
      offset: 0,
    });
    const takeover = screen.getByRole("button", {
      name: "Take over live session",
    }) as HTMLButtonElement;
    expect(takeover.disabled).toBe(true);
  });

  it("sends the selected browser capture to the conversation", async () => {
    const onSendToConversation = vi.fn();
    const { runtime } = browserRuntime();
    render(
      <TestInspector
        runtime={runtime}
        artifacts={[screenshotArtifact, unrelatedArtifact]}
        initialTab="browser"
        onSendToConversation={onSendToConversation}
      />,
    );

    // The action belongs to the selected capture, not the list as a whole.
    expect(
      screen.queryByRole("button", { name: "Send to conversation" }),
    ).toBeNull();

    fireEvent.click(
      await screen.findByRole("button", { name: /screenshot\.png/ }),
    );
    const send = screen.getByRole("button", {
      name: "Send to conversation",
    }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    expect(
      screen.queryByText(/No conversation composer is available/),
    ).toBeNull();

    fireEvent.click(send);
    expect(onSendToConversation).toHaveBeenCalledTimes(1);
    expect(onSendToConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        id: screenshotArtifact.id,
        name: screenshotArtifact.name,
        storagePath: screenshotArtifact.storagePath,
      }),
    );
  });

  it("disables Send to conversation without a conversation composer", async () => {
    const { runtime } = browserRuntime();
    render(
      <TestInspector
        runtime={runtime}
        artifacts={[screenshotArtifact]}
        initialTab="browser"
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: /screenshot\.png/ }),
    );
    const send = screen.getByRole("button", {
      name: "Send to conversation",
    }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(
      screen.getByText(/No conversation composer is available/),
    ).toBeTruthy();

    // The still-unwired takeover keeps its own disabled reason.
    const takeover = screen.getByRole("button", {
      name: "Take over live session",
    }) as HTMLButtonElement;
    expect(takeover.disabled).toBe(true);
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
