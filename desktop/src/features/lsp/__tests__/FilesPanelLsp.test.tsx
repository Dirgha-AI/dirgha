import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../../app/i18n";
import { FilesPanel } from "../../inspector/FilesPanel";
import type { CodeWorkbenchController } from "../../workbench/useCodeWorkbench";
import {
  FakeLspServer,
} from "./fakeLspServer";

initI18n();

vi.mock("../../workbench/LocalMonacoEditor", () => ({
  default: (props: {
    modelPath?: string;
    value?: string;
    revealTarget?: {
      path: string;
      range: { start: { line: number; character: number } };
    } | null;
    onGoToDefinition?(position: { line: number; character: number }): void;
    onFindReferences?(position: { line: number; character: number }): void;
    onOpenSymbols?(): void;
  }) => (
    <div>
      <span data-testid="editor-model">{props.modelPath}</span>
      <span data-testid="editor-value">{props.value}</span>
      <span data-testid="reveal-target">
        {props.revealTarget
          ? `${props.revealTarget.path}:${props.revealTarget.range.start.line + 1}:${props.revealTarget.range.start.character + 1}`
          : "none"}
      </span>
      <button
        type="button"
        onClick={() => props.onGoToDefinition?.({ line: 1, character: 2 })}
      >
        Trigger Definition
      </button>
      <button
        type="button"
        onClick={() => props.onFindReferences?.({ line: 1, character: 2 })}
      >
        Trigger References
      </button>
      <button type="button" onClick={() => props.onOpenSymbols?.()}>
        Trigger Symbols
      </button>
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const range = (line: number, character: number) => ({
  start: { line, character },
  end: { line, character: character + 4 },
});

function workbenchFor(
  path: string,
  content: string,
  overrides: Partial<CodeWorkbenchController> = {},
): CodeWorkbenchController {
  return {
    entries: [
      {
        path,
        name: path.split("/").pop() ?? path,
        kind: "file",
        size: content.length,
        modifiedAt: null,
        hidden: false,
      },
    ],
    entriesTruncated: false,
    git: null,
    diffs: [],
    tests: [],
    lastTestRun: null,
    tabs: [],
    activePath: null,
    activeTab: null,
    file: {
      path,
      content,
      byteSize: content.length,
      sha256: "sha",
      lineCount: content.split("\n").length,
      truncated: false,
    },
    draft: content,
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
    readFileForContext: vi.fn(async () => ({
      path,
      content,
      byteSize: content.length,
      sha256: "sha",
      lineCount: content.split("\n").length,
      truncated: false,
    })),
    createWorktree: vi.fn(async () => undefined),
    resolveWorktree: vi.fn(async () => undefined),
    ...overrides,
  } as CodeWorkbenchController;
}

function Harness({
  adapter,
  initialPath = "src/a.ts",
  width,
}: {
  adapter: FakeLspServer;
  initialPath?: string;
  width?: number;
}) {
  const [document, setDocument] = useState({
    path: initialPath,
    content: "const a = 1;",
  });
  const openFile = async (path: string) => {
    setDocument({
      path,
      content: path.endsWith("lib.ts") ? "export const lib = 1;" : "const a = 1;",
    });
  };
  const workbench = workbenchFor(document.path, document.content, {
    setDraft: (value: string) =>
      setDocument((current) => ({ ...current, content: value })),
    openFile,
  });
  return (
    <div style={width ? { width: `${width}px` } : undefined}>
      <FilesPanel
        runtime={{} as never}
        trusted
        hasActiveTurn={false}
        workbench={workbench}
        onOpenFile={openFile}
        workspaceRoot="/ws"
        lspAdapter={adapter}
      />
    </div>
  );
}

describe("FilesPanel LSP integration", () => {
  it("jumps to a same-file definition range", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/definition": () => [
          { uri: "file:///ws/src/a.ts", range: range(2, 4) },
        ],
      },
    });
    render(<Harness adapter={server} />);
    fireEvent.click(await screen.findByText("Trigger Definition"));
    await waitFor(() =>
      expect(screen.getByTestId("reveal-target").textContent).toBe(
        "src/a.ts:3:5",
      ),
    );
  });

  it("opens the target file and reveals the definition range", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/definition": () => [
          { uri: "file:///ws/src/lib.ts", range: range(4, 1) },
        ],
      },
    });
    render(<Harness adapter={server} />);
    fireEvent.click(await screen.findByText("Trigger Definition"));
    await waitFor(() =>
      expect(screen.getByTestId("editor-model").textContent).toBe(
        "src/lib.ts",
      ),
    );
    expect(screen.getByTestId("reveal-target").textContent).toBe(
      "src/lib.ts:5:2",
    );
  });

  it("shows honest empty and error states for definition", async () => {
    const server = new FakeLspServer({
      handlers: { "textDocument/definition": () => [] },
    });
    render(<Harness adapter={server} />);
    fireEvent.click(await screen.findByText("Trigger Definition"));
    expect(await screen.findByText("No definition found.")).toBeTruthy();

    server.setHandler("textDocument/definition", () => {
      throw new Error("definition failed");
    });
    fireEvent.click(screen.getByText("Trigger Definition"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("definition failed"),
    );
  });

  it("shows references and jumps with keyboard navigation", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/references": () => [
          { uri: "file:///ws/src/a.ts", range: range(1, 0) },
          { uri: "file:///ws/src/lib.ts", range: range(6, 2) },
        ],
      },
    });
    render(<Harness adapter={server} />);
    fireEvent.click(await screen.findByText("Trigger References"));
    const listbox = await screen.findByRole("listbox", { name: "References" });
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByTestId("editor-model").textContent).toBe(
        "src/lib.ts",
      ),
    );
    expect(screen.getByTestId("reveal-target").textContent).toBe(
      "src/lib.ts:7:3",
    );
    expect(screen.queryByRole("listbox", { name: "References" })).toBeNull();
  });

  it("shows honest empty and error states for references", async () => {
    const server = new FakeLspServer({
      handlers: { "textDocument/references": () => [] },
    });
    render(<Harness adapter={server} />);
    fireEvent.click(await screen.findByText("Trigger References"));
    expect(await screen.findByText("No references found.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    server.setHandler("textDocument/references", () => {
      throw new Error("references offline");
    });
    fireEvent.click(screen.getByText("Trigger References"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "references offline",
      ),
    );
  });

  it("picks document and workspace symbols and jumps to the symbol", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/documentSymbol": () => [
          {
            name: "parseConfig",
            kind: 12,
            range: range(1, 0),
            selectionRange: range(1, 0),
          },
        ],
        "workspace/symbol": () => [
          {
            name: "remoteHelper",
            kind: 12,
            location: { uri: "file:///ws/src/lib.ts", range: range(8, 0) },
          },
        ],
      },
    });
    render(<Harness adapter={server} />);
    fireEvent.click(await screen.findByText("Trigger Symbols"));
    expect(await screen.findByText("parseConfig")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Workspace" }));
    expect(await screen.findByText("remoteHelper")).toBeTruthy();
    fireEvent.keyDown(screen.getByLabelText("Filter symbols"), {
      key: "Enter",
    });
    await waitFor(() =>
      expect(screen.getByTestId("editor-model").textContent).toBe(
        "src/lib.ts",
      ),
    );
    expect(screen.getByTestId("reveal-target").textContent).toBe(
      "src/lib.ts:9:1",
    );
  });

  it("shows LSP unavailable for an unconfigured language without spawning", async () => {
    const server = new FakeLspServer();
    render(<Harness adapter={server} initialPath="notes.txt" />);
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("LSP unavailable");
    expect(status.textContent).toContain('No LSP server is configured for "plaintext"');
    expect(server.specs).toHaveLength(0);
  });

  it("shows LSP unavailable when the injected process host refuses to spawn", async () => {
    const server = new FakeLspServer({
      spawnError: new Error("no local process host"),
    });
    render(<Harness adapter={server} />);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "LSP unavailable: no local process host",
      ),
    );
  });

  it("renders editor and references overlay at three viewport widths", async () => {
    for (const width of [390, 900, 1440]) {
      cleanup();
      const server = new FakeLspServer({
        handlers: {
          "textDocument/references": () => [
            { uri: "file:///ws/src/a.ts", range: range(1, 0) },
            { uri: "file:///ws/src/a.ts", range: range(2, 0) },
          ],
        },
      });
      render(<Harness adapter={server} width={width} />);
      fireEvent.click(await screen.findByText("Trigger References"));
      expect(
        await screen.findByRole("listbox", { name: "References" }),
      ).toBeTruthy();
      expect(screen.getAllByRole("option")).toHaveLength(2);
      expect(screen.getByTestId("editor-model").textContent).toBe("src/a.ts");
      const sizedOverlayChildren = document.querySelectorAll<HTMLElement>(
        '[data-lsp-overlay] [style*="width"]',
      );
      expect(sizedOverlayChildren).toHaveLength(0);
    }
  });
});
