import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useMemo, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { SettingsSnapshot } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import type { TimerApi } from "../nextEdit/latency";
import type {
  NextEditProvider,
  NextEditSuggestion,
} from "../nextEdit/types";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { FilesPanel } from "./FilesPanel";

vi.mock("../workbench/LocalMonacoEditor", () => ({
  default: ({
    value,
    onChange,
    onCursorChange,
  }: {
    value?: string;
    onChange?(value: string | undefined): void;
    onCursorChange?(cursor: { line: number; column: number }): void;
  }) => (
    <textarea
      aria-label="File editor"
      value={value}
      onFocus={() => onCursorChange?.({ line: 2, column: 1 })}
      onChange={(event) => onChange?.(event.target.value)}
    />
  ),
}));

const INITIAL = "const oldName = 1;\nconst value = oldName;";
const EDITED = "const newName = 1;\nconst value = oldName;";

function settingsWith(
  enabled: boolean,
  latencyBudgetMs = 800,
): SettingsSnapshot {
  return {
    configPath: "/tmp/deepcode_config.json",
    configRevision: "rev-1",
    agents: {},
    security: {},
    permissionModeExplicit: false,
    userAccessPreset: null,
    projectAccessPreset: null,
    resolvedDefaultSecurityProfile: {
      accessPreset: "ask",
      permissionMode: "default",
      commandSandbox: true,
      filesystemScope: "workspace",
      approvalPolicy: "on_request",
      permissionRules: [],
    },
    resolvedDefaultSecuritySource: "built_in",
    ignoredProjectSecurity: [],
    providers: [],
    models: [],
    editor: { inlineCompletions: { enabled, debounceMs: 120, latencyBudgetMs, maxTokens: 64 } },
  } as unknown as SettingsSnapshot;
}

function baseWorkbench(draft: string): CodeWorkbenchController {
  return {
    entries: [
      {
        path: "src/a.ts",
        name: "a.ts",
        kind: "file",
        size: draft.length,
        modifiedAt: null,
        hidden: false,
      },
    ],
    entriesTruncated: false,
    git: null,
    diffs: [],
    tests: [],
    lastTestRun: null,
    file: {
      path: "src/a.ts",
      content: INITIAL,
      byteSize: INITIAL.length,
      sha256: "sha",
      lineCount: 2,
      truncated: false,
    },
    draft,
    tabs: [],
    activePath: null,
    activeTab: null,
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
    readFileForContext: vi.fn(async () => {
      throw new Error("offline in test");
    }),
    createWorktree: vi.fn(async () => {}),
    resolveWorktree: vi.fn(async () => {}),
  };
}

interface HarnessProps {
  enabled: boolean;
  initialDraft?: string;
  budgetMs?: number;
  provider?: NextEditProvider;
  now?: () => number;
  timers?: TimerApi;
  onSetDraft?: (value: string) => void;
}

function Harness({
  enabled,
  initialDraft = INITIAL,
  budgetMs = 800,
  provider,
  now,
  timers,
  onSetDraft,
}: HarnessProps) {
  const [draft, setDraft] = useState(initialDraft);
  const workbench = useMemo<CodeWorkbenchController>(
    () => ({
      ...baseWorkbench(initialDraft),
      draft,
      setDraft: (value: string) => {
        onSetDraft?.(value);
        setDraft(value);
      },
    }),
    [draft, initialDraft, onSetDraft],
  );
  const runtime = {
    request: vi.fn(async () => {
      throw new Error("offline in test");
    }),
    onNotification: vi.fn(async () => () => undefined),
  } as unknown as ClientRuntime;
  return (
    <FilesPanel
      runtime={runtime}
      trusted
      hasActiveTurn={false}
      workbench={workbench}
      settings={settingsWith(enabled, budgetMs)}
      nextEdit={{ provider, now, timers }}
      onOpenFile={vi.fn(async () => {})}
    />
  );
}

function manualTimers(clock: { t: number }): {
  timers: TimerApi;
  fireDue(): void;
} {
  const tasks = new Map<number, { at: number; fn: () => void }>();
  let nextId = 0;
  return {
    timers: {
      setTimeout(fn, ms) {
        const id = (nextId += 1);
        tasks.set(id, { at: clock.t + ms, fn });
        return id;
      },
      clearTimeout(handle) {
        tasks.delete(handle as number);
      },
    },
    fireDue() {
      for (const [id, task] of [...tasks]) {
        if (task.at <= clock.t) {
          tasks.delete(id);
          task.fn();
        }
      }
    },
  };
}

function installViewport(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  window.matchMedia = ((query: string) => ({
    matches: /max-width:\s*420px/.test(query) ? width <= 420 : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

beforeAll(() => initI18n());
beforeEach(() => __setLocaleForTests("en"));
afterEach(cleanup);

describe("FilesPanel next-edit", () => {
  it("disables prediction when the shared toggle is off", async () => {
    const predict = vi.fn(async () => []);
    const provider: NextEditProvider = { predict };
    const setDraft = vi.fn();
    render(
      <Harness
        enabled={false}
        provider={provider}
        onSetDraft={setDraft}
      />,
    );
    const editor = (await screen.findByLabelText(
      "File editor",
    )) as HTMLTextAreaElement;
    expect(
      document.querySelector('[data-next-edit-enabled="false"]'),
    ).toBeTruthy();
    expect(screen.queryByText("Next edit on")).toBeNull();

    fireEvent.change(editor, { target: { value: EDITED } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(predict).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Next edit suggestion" })).toBeNull();
    expect(setDraft).toHaveBeenCalledWith(EDITED);
  });

  it("shows a ghost diff after an edit and applies only on Tab accept", async () => {
    const setDraft = vi.fn();
    render(<Harness enabled initialDraft={INITIAL} onSetDraft={setDraft} />);
    const editor = (await screen.findByLabelText(
      "File editor",
    )) as HTMLTextAreaElement;

    fireEvent.change(editor, { target: { value: EDITED } });
    const ghost = await screen.findByRole("group", {
      name: "Next edit suggestion",
    });
    expect(ghost.getAttribute("data-next-edit-line")).toBe("2");
    expect(ghost.getAttribute("data-next-edit-reason")).toBe("rename");
    expect(ghost.querySelector('[data-next-edit-old="-oldName"]')).toBeTruthy();
    expect(ghost.querySelector('[data-next-edit-new="+newName"]')).toBeTruthy();
    expect(screen.getByText("Next edit ready")).toBeTruthy();
    // Nothing is applied just because the suggestion appeared.
    expect(setDraft.mock.calls).toEqual([[EDITED]]);
    expect(editor.value).toBe(EDITED);

    fireEvent.keyDown(editor, { key: "Tab" });
    expect(setDraft).toHaveBeenLastCalledWith(
      "const newName = 1;\nconst value = newName;",
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("group", { name: "Next edit suggestion" }),
      ).toBeNull(),
    );
  });

  it("dismisses on Escape without applying the suggestion", async () => {
    const setDraft = vi.fn();
    render(<Harness enabled initialDraft={INITIAL} onSetDraft={setDraft} />);
    const editor = (await screen.findByLabelText(
      "File editor",
    )) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: EDITED } });
    await screen.findByRole("group", { name: "Next edit suggestion" });

    fireEvent.keyDown(editor, { key: "Escape" });
    expect(
      screen.queryByRole("group", { name: "Next edit suggestion" }),
    ).toBeNull();
    expect(setDraft.mock.calls).toEqual([[EDITED]]);
    expect(editor.value).toBe(EDITED);
  });

  it("never auto-applies when the user keeps typing", async () => {
    const setDraft = vi.fn();
    render(<Harness enabled initialDraft={INITIAL} onSetDraft={setDraft} />);
    const editor = (await screen.findByLabelText(
      "File editor",
    )) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: EDITED } });
    await screen.findByRole("group", { name: "Next edit suggestion" });
    expect(editor.value).toBe(EDITED);

    const moreTyped = `${EDITED}\nconst extra = oldName;`;
    fireEvent.change(editor, { target: { value: moreTyped } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(editor.value).toBe(moreTyped);
    expect(
      setDraft.mock.calls.some(([value]) =>
        String(value).includes("const value = newName;"),
      ),
    ).toBe(false);
  });

  it("aborts a slow provider at the budget and shows no late ghost text", async () => {
    const clock = { t: 1_000 };
    const fake = manualTimers(clock);
    let captured: AbortSignal | null = null;
    let resolveLate: ((value: NextEditSuggestion[]) => void) | null = null;
    const provider: NextEditProvider = {
      predict(_request, options) {
        captured = options?.signal ?? null;
        return new Promise((resolve) => {
          resolveLate = resolve;
        });
      },
    };
    const setDraft = vi.fn();
    render(
      <Harness
        enabled
        provider={provider}
        now={() => clock.t}
        timers={fake.timers}
        onSetDraft={setDraft}
      />,
    );
    const editor = (await screen.findByLabelText(
      "File editor",
    )) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: EDITED } });
    await waitFor(() => expect(captured).not.toBeNull());

    clock.t += 800;
    await act(async () => {
      fake.fireDue();
      await Promise.resolve();
    });
    await waitFor(() => expect(captured?.aborted).toBe(true));
    expect(
      screen.queryByRole("group", { name: "Next edit suggestion" }),
    ).toBeNull();

    await act(async () => {
      resolveLate?.([
        {
          id: "late",
          path: "src/a.ts",
          line: 2,
          column: 1,
          score: 10,
          reason: "rename",
          edit: {
            startLine: 2,
            startColumn: 8,
            endLine: 2,
            endColumn: 15,
            oldText: "oldName",
            newText: "newName",
          },
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      screen.queryByRole("group", { name: "Next edit suggestion" }),
    ).toBeNull();
    expect(setDraft.mock.calls).toEqual([[EDITED]]);
  });

  it("renders the suggestion at 320, 768 and 1440 widths", async () => {
    for (const width of [320, 768, 1440]) {
      installViewport(width);
      const { unmount } = render(
        <div style={{ width: `${width}px` }}>
          <Harness enabled initialDraft={INITIAL} />
        </div>,
      );
      const editor = (await screen.findByLabelText(
        "File editor",
      )) as HTMLTextAreaElement;
      fireEvent.change(editor, { target: { value: EDITED } });
      const ghost = await screen.findByRole("group", {
        name: "Next edit suggestion",
      });
      expect(ghost).toBeTruthy();
      expect(screen.getByText("Next edit ready")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
      unmount();
    }
  });
});
