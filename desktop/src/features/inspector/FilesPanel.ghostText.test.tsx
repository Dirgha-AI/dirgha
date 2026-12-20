import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { GhostTextConfig } from "../workbench/ghostText";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import type { ClientRuntime } from "../../rpc/contracts";
import { FilesPanel } from "./FilesPanel";

const runtime = {} as ClientRuntime;

vi.mock("../workbench/LocalMonacoEditor", () => ({
  default: ({ ghostText }: { ghostText?: GhostTextConfig }) => (
    <div
      data-testid="editor"
      data-ghost-enabled={String(Boolean(ghostText?.settings.enabled))}
      data-ghost-available={String(Boolean(ghostText?.availability.available))}
    />
  ),
}));

function workbench(): CodeWorkbenchController {
  const file = {
    path: "a.ts",
    content: "const answer",
    byteSize: 12,
    sha256: "sha",
    lineCount: 1,
    truncated: false,
  };
  return {
    entries: [{ path: "a.ts", name: "a.ts", kind: "file", size: 1, modifiedAt: null, hidden: false }],
    entriesTruncated: false,
    git: null,
    diffs: [],
    tests: [],
    lastTestRun: null,
    tabs: [{ path: "a.ts", file, draft: "const answer" }],
    activePath: "a.ts",
    file,
    draft: "const answer",
    activeTab: { path: "a.ts", file, draft: "const answer" },
    loading: false,
    error: null,
    gitError: null,
    testError: null,
    refresh: vi.fn(async () => {}),
    openFile: vi.fn(async () => {}),
    selectTab: vi.fn(),
    closeTab: vi.fn(),
    setDraft: vi.fn(),
    revertDraft: vi.fn(),
    saveFile: vi.fn(async () => {}),
    runTest: vi.fn(async () => {}),
    discardChange: vi.fn(async () => {}),
    applyHunk: vi.fn(async () => {}),
    readFileForContext: vi.fn(async () => file),
    createWorktree: vi.fn(async () => {}),
    resolveWorktree: vi.fn(async () => {}),
  };
}

const endpoint = { complete: vi.fn(async () => ({ text: " = 42" })) };

beforeAll(() => initI18n());
beforeEach(() => __setLocaleForTests("en"));
afterEach(cleanup);

describe("FilesPanel ghost text status", () => {
  it("stays silent when ghost text is off", async () => {
    render(
      <FilesPanel
        runtime={runtime}
        trusted
        hasActiveTurn={false}
        workbench={workbench()}
        ghostText={{
          settings: {
            enabled: false,
            debounceMs: 120,
            latencyBudgetMs: 800,
            maxTokens: 64,
          },
          availability: { available: false, reason: "disabled" },
          endpoint,
        }}
        onOpenFile={vi.fn(async () => {})}
      />,
    );
    expect(await screen.findByTestId("editor")).toBeTruthy();
    expect(screen.queryByText(/Ghost text/)).toBeNull();
  });

  it("shows the active hint and passes ghost text to the editor", async () => {
    render(
      <FilesPanel
        runtime={runtime}
        trusted
        hasActiveTurn={false}
        workbench={workbench()}
        ghostText={{
          settings: {
            enabled: true,
            debounceMs: 120,
            latencyBudgetMs: 800,
            maxTokens: 64,
          },
          availability: { available: true, reason: null },
          endpoint,
        }}
        onOpenFile={vi.fn(async () => {})}
      />,
    );
    const editor = await screen.findByTestId("editor");
    expect(editor.getAttribute("data-ghost-enabled")).toBe("true");
    expect(editor.getAttribute("data-ghost-available")).toBe("true");
    expect(screen.getByText(/Ghost text on · Tab accepts/)).toBeTruthy();
  });

  it("explains honestly when no provider is configured", async () => {
    render(
      <FilesPanel
        runtime={runtime}
        trusted
        hasActiveTurn={false}
        workbench={workbench()}
        ghostText={{
          settings: {
            enabled: true,
            debounceMs: 120,
            latencyBudgetMs: 800,
            maxTokens: 64,
          },
          availability: { available: false, reason: "no_provider" },
          endpoint,
        }}
        onOpenFile={vi.fn(async () => {})}
      />,
    );
    await screen.findByTestId("editor");
    expect(
      screen.getByText(/no model provider is configured/i),
    ).toBeTruthy();
  });
});
