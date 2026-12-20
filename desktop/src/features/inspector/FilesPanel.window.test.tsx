/**
 * File-tree "Open in new window" entry (DESK-27 follow-up): every file entry
 * offers the action, it passes the file path to the injected handler, and
 * it stays reachable at 320 / 768 / 1440.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { DesktopInspectorTab } from "../../app/useDesktopUi";
import type { Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { Inspector } from "./Inspector";

vi.mock("../workbench/LocalMonacoEditor", () => ({
  default: ({ value }: { value?: string }) => (
    <textarea aria-label="File editor" value={value} readOnly />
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

function runtime(): ClientRuntime {
  const request = vi.fn(async (method: string, params: { path?: string }) => {
    switch (method) {
      case "file/list":
        return { entries: [entry("src/a.ts"), entry("src/b.ts")], truncated: false };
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
            content: "content",
            byteSize: 7,
            sha256: "sha",
            lineCount: 1,
            truncated: false,
          },
        };
      default:
        throw new Error(method);
    }
  });
  return { request } as unknown as ClientRuntime;
}

function renderFiles(
  onOpenInNewWindow: (path: string) => void | Promise<unknown>,
) {
  const tab: DesktopInspectorTab = "files";
  return render(
    <Inspector
      runtime={runtime()}
      thread={thread}
      trusted
      turns={[]}
      items={[]}
      workflows={[]}
      artifacts={[]}
      selectedItemId={null}
      tab={tab}
      onSelectItem={vi.fn()}
      onTabChange={vi.fn()}
      onDirtyChange={vi.fn()}
      onClose={vi.fn()}
      onOpenInNewWindow={onOpenInNewWindow}
    />,
  );
}

function setWidth(width: number): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const limit = /\(max-width:\s*(\d+)px\)/.exec(query);
      return {
        matches: limit ? width <= Number(limit[1]) : false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
    },
  });
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
  vi.restoreAllMocks();
});

describe("file-tree open in new window", () => {
  it("passes the file path to the window-open handler", async () => {
    const onOpen = vi.fn();
    renderFiles(onOpen);
    const action = await screen.findByRole("button", {
      name: "Open in new window: src/a.ts",
    });
    expect((action as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(action);
    expect(onOpen).toHaveBeenCalledWith("src/a.ts");
    // The ordinary file row still opens the file in this window.
    expect(screen.getByRole("button", { name: "a.ts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open in new window: src/b.ts" })).toBeTruthy();
  }, 60000);

  it.each([320, 768, 1440] as const)(
    "keeps the action reachable at %ipx",
    async (width) => {
      setWidth(width);
      renderFiles(vi.fn());
      const action = await screen.findByRole("button", {
        name: "Open in new window: src/a.ts",
      });
      expect(action.getAttribute("title")).toBe("Open in new window");
      expect((action as HTMLButtonElement).disabled).toBe(false);
      expect(screen.getByRole("button", { name: "a.ts" })).toBeTruthy();
    },
  );
});
