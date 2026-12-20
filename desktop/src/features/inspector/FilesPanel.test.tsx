import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";

import type { DesktopInspectorTab } from "../../app/useDesktopUi";
import type { Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { Inspector } from "./Inspector";

vi.mock("../workbench/LocalMonacoEditor", () => ({
  default: ({
    value,
    onChange,
    options,
  }: {
    value?: string;
    onChange?(value: string | undefined): void;
    options?: { readOnly?: boolean };
  }) => (
    <textarea
      aria-label="File editor"
      data-readonly={options?.readOnly ? "true" : "false"}
      readOnly={Boolean(options?.readOnly)}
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

function entry(path: string) {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    kind: "file",
    size: 1,
    modifiedAt: null,
    hidden: false,
  };
}

function workbenchRuntime() {
  const contents: Record<string, string> = {
    "src/a.ts": "content of src/a.ts",
    "src/b.ts": "content of src/b.ts",
    "src/c.ts": "content of src/c.ts",
  };
  const shas: Record<string, string> = {
    "src/a.ts": "sha-src/a.ts",
    "src/b.ts": "sha-src/b.ts",
    "src/c.ts": "sha-src/c.ts",
  };
  const request = vi.fn(
    async (
      method: string,
      params: { threadId?: string; path?: string; content?: string },
    ) => {
      switch (method) {
        case "file/list":
          return {
            entries: [
              entry("src/a.ts"),
              entry("src/b.ts"),
              entry("src/c.ts"),
            ],
            truncated: false,
          };
        case "git/status":
          return { status: null };
        case "git/diff":
          return { files: [] };
        case "test/discover":
          return { commands: [] };
        case "file/read": {
          const path = params.path ?? "";
          const content = contents[path] ?? "";
          return {
            file: {
              path,
              content,
              byteSize: content.length,
              sha256: shas[path] ?? null,
              lineCount: content.split("\n").length,
              truncated: false,
            },
          };
        }
        case "file/write": {
          const path = params.path ?? "";
          contents[path] = params.content ?? "";
          shas[path] = `saved-${path}`;
          const content = contents[path];
          return {
            file: {
              path,
              content,
              byteSize: content.length,
              sha256: shas[path],
              lineCount: content.split("\n").length,
              truncated: false,
            },
          };
        }
        default:
          throw new Error(method);
      }
    },
  );
  return { request, runtime: { request } as unknown as ClientRuntime };
}

function TestInspector({
  runtime,
  trusted = true,
}: {
  runtime: ClientRuntime;
  trusted?: boolean;
}) {
  const [tab, setTab] = useState<DesktopInspectorTab>("files");
  return (
    <Inspector
      runtime={runtime}
      thread={thread}
      trusted={trusted}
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

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("FilesPanel editor workbench", () => {
  it("opens three files, tracks dirty tabs, saves, and confirms dirty close", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { request, runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} />);

    const tablist = () => screen.getByRole("tablist", { name: "Open files" });

    for (const name of ["a.ts", "b.ts", "c.ts"]) {
      fireEvent.click(await screen.findByRole("button", { name }));
      await waitFor(() =>
        expect(
          screen.getByRole("tablist", { name: "Open files" }),
        ).toBeTruthy(),
      );
    }
    await waitFor(() =>
      expect(
        (screen.getByLabelText("File editor") as HTMLTextAreaElement).value,
      ).toBe("content of src/c.ts"),
    );
    expect(within(tablist()).getAllByRole("tab")).toHaveLength(3);
    expect(
      within(tablist())
        .getByRole("tab", { name: /c\.ts/ })
        .getAttribute("aria-selected"),
    ).toBe("true");

    // Breadcrumb follows the active tab.
    const crumbs = screen.getByRole("navigation", { name: "File path" });
    expect(crumbs.textContent).toContain("src");
    expect(crumbs.textContent).toContain("c.ts");

    fireEvent.click(within(tablist()).getByRole("tab", { name: /a\.ts/ }));
    await waitFor(() =>
      expect(
        (screen.getByLabelText("File editor") as HTMLTextAreaElement).value,
      ).toBe("content of src/a.ts"),
    );
    expect(
      screen.getByRole("navigation", { name: "File path" }).textContent,
    ).toContain("a.ts");
    expect(
      screen.getByRole("navigation", { name: "File path" }).textContent,
    ).not.toContain("c.ts");

    // Editing marks only the active tab dirty.
    fireEvent.change(screen.getByLabelText("File editor"), {
      target: { value: "edited a" },
    });
    const tabA = () =>
      within(tablist()).getByRole("tab", { name: /a\.ts/ });
    expect(tabA().getAttribute("data-dirty")).toBe("true");
    expect(within(tabA()).getByLabelText("Unsaved")).toBeTruthy();
    expect(
      within(tablist())
        .getByRole("tab", { name: /b\.ts/ })
        .getAttribute("data-dirty"),
    ).toBeNull();

    // Save persists through file/write with the original revision.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(request.mock.calls.some(([method]) => method === "file/write")).toBe(
        true,
      ),
    );
    const write = request.mock.calls.find(
      ([method]) => method === "file/write",
    );
    expect(write?.[1]).toEqual({
      threadId: "thread-1",
      path: "src/a.ts",
      content: "edited a",
      expectedSha256: "sha-src/a.ts",
    });
    await waitFor(() => expect(tabA().getAttribute("data-dirty")).toBeNull());
    expect(within(tablist()).getAllByRole("tab")).toHaveLength(3);

    // A dirty close asks first; cancelling keeps the tab and draft.
    fireEvent.click(within(tablist()).getByRole("tab", { name: /b\.ts/ }));
    await waitFor(() =>
      expect(
        (screen.getByLabelText("File editor") as HTMLTextAreaElement).value,
      ).toBe("content of src/b.ts"),
    );
    fireEvent.change(screen.getByLabelText("File editor"), {
      target: { value: "edited b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Close b.ts" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(within(tablist()).getByRole("tab", { name: /b\.ts/ })).toBeTruthy();
    expect(
      (screen.getByLabelText("File editor") as HTMLTextAreaElement).value,
    ).toBe("edited b");

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Close b.ts" }));
    await waitFor(() =>
      expect(
        within(tablist()).queryByRole("tab", { name: /b\.ts/ }),
      ).toBeNull(),
    );
    expect(confirm).toHaveBeenCalledTimes(2);

    // Closing a clean tab does not prompt.
    fireEvent.click(screen.getByRole("button", { name: "Close c.ts" }));
    await waitFor(() =>
      expect(
        within(tablist()).queryByRole("tab", { name: /c\.ts/ }),
      ).toBeNull(),
    );
    expect(confirm).toHaveBeenCalledTimes(2);

    // Closing the saved tab and reopening it reads the persisted content.
    fireEvent.click(screen.getByRole("button", { name: "Close a.ts" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("tablist", { name: "Open files" }),
      ).toBeNull(),
    );
    fireEvent.click(screen.getByRole("button", { name: "a.ts" }));
    await waitFor(() =>
      expect(
        (screen.getByLabelText("File editor") as HTMLTextAreaElement).value,
      ).toBe("edited a"),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("shows a read-only banner and disables edits for an untrusted folder", async () => {
    const { request, runtime } = workbenchRuntime();
    render(<TestInspector runtime={runtime} trusted={false} />);

    fireEvent.click(await screen.findByRole("button", { name: "a.ts" }));
    const editor = (await screen.findByLabelText(
      "File editor",
    )) as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("content of src/a.ts"));

    const banner = screen.getByText(
      "Read-only: trust this folder to edit files.",
    );
    expect(banner.getAttribute("role")).toBe("status");
    expect(editor.readOnly).toBe(true);
    expect(editor.getAttribute("data-readonly")).toBe("true");
    expect(
      (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.change(editor, { target: { value: "not allowed" } });
    expect(
      (screen.getByLabelText("File editor") as HTMLTextAreaElement).value,
    ).toBe("content of src/a.ts");
    const tab = within(
      screen.getByRole("tablist", { name: "Open files" }),
    ).getByRole("tab", { name: /a\.ts/ });
    expect(tab.getAttribute("data-dirty")).toBeNull();
    expect(request.mock.calls.some(([method]) => method === "file/write")).toBe(
      false,
    );
  });
});
