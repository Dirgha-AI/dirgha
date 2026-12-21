import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../app/escapeLayer";
import { initI18n } from "../../app/i18n";
import { setKeybinding } from "../../app/settings/keybindings";
import { __resetDialogsForTests } from "../../components/dialogStack";
import type { FileEntry, Project, Thread } from "../../generated/app-server";
import { modKey } from "../../platform/modKey";
import {
  CommandPalette,
  isCommandPaletteShortcut,
  type CommandPaletteProps,
} from "./CommandPalette";
import {
  RECENT_COMMANDS_STORAGE_KEY,
  type CommandContext,
} from "./commands";
import {
  createSessionSearchProvider,
  searchWorkspaceFiles,
} from "./paletteProviders";

initI18n();

const project: Project = {
  id: "proj-1",
  canonicalPath: "/workspace/demo",
  displayName: "Demo",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-19T00:00:00Z",
  updatedAt: "2026-12-19T00:00:00Z",
  lastOpenedAt: "2026-12-19T00:00:00Z",
};

const thread: Thread = {
  id: "thread-1",
  projectId: "proj-1",
  parentThreadId: null,
  title: "Recovered task",
  mode: "code",
  status: "idle",
  model: null,
  connectionId: null,
  reasoningEffort: null,
  contextWindow: null,
  accessPresetOverride: null,
  workspacePath: "/workspace/demo",
  worktreePath: null,
  createdAt: "2026-12-19T00:00:00Z",
  updatedAt: "2026-12-19T00:00:00Z",
  archivedAt: null,
};

function makeContext(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    destination: "threads",
    narrow: false,
    busy: false,
    settingsOpen: false,
    configPath: "/tmp/dirgha-config.json",
    project,
    thread,
    transcriptMode: "normal",
    theme: "system",
    hasImportedTheme: false,
    fontSize: 14,
    clipboardAvailable: true,
    navigate: vi.fn(),
    openSettings: vi.fn(),
    closeSettings: vi.fn(),
    createThread: vi.fn(),
    forkThread: vi.fn(),
    renameThread: vi.fn(),
    archiveThread: vi.fn(),
    deleteThread: vi.fn(),
    openProject: vi.fn(),
    trustProject: vi.fn(),
    restartRuntime: vi.fn(),
    toggleInspector: vi.fn(),
    openInspector: vi.fn(),
    toggleSidebar: vi.fn(),
    toggleThreadExpanded: vi.fn(),
    setTranscriptMode: vi.fn(),
    setTheme: vi.fn(),
    resetAppearance: vi.fn(),
    setFontSize: vi.fn(),
    copyText: vi.fn(),
    openConfigFile: vi.fn(),
    openHandoff: vi.fn(),
    canOpenInNewWindow: true,
    openInNewWindowReason: null,
    openCurrentSessionInNewWindow: vi.fn(),
    ...overrides,
  };
}

beforeAll(() => {
  if (!("ResizeObserver" in globalThis)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver =
      ResizeObserverStub;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
});

function renderPalette(overrides: Partial<CommandPaletteProps> = {}) {
  const context = overrides.context ?? makeContext();
  const props: CommandPaletteProps = {
    open: true,
    onClose: vi.fn(),
    context,
    ...overrides,
  };
  const result = render(<CommandPalette {...props} />);
  return { ...result, props, context };
}

function optionFor(label: string): HTMLElement {
  const option = screen.getByText(label).closest('[role="option"]');
  if (!option) throw new Error(`No palette option row for ${label}`);
  return option as HTMLElement;
}

const waitForProvider = (
  callback: () => void | Promise<void>,
  timeout = 5000,
) => waitFor(callback, { timeout });

describe("CommandPalette", () => {
  it("matches Ctrl+K / Cmd+K and ignores unrelated keys", () => {
    expect(
      isCommandPaletteShortcut({ key: "k", ctrlKey: true, metaKey: false, altKey: false }),
    ).toBe(true);
    expect(
      isCommandPaletteShortcut({ key: "K", ctrlKey: false, metaKey: true, altKey: false }),
    ).toBe(true);
    expect(
      isCommandPaletteShortcut({ key: "k", ctrlKey: true, metaKey: false, altKey: true }),
    ).toBe(false);
    expect(
      isCommandPaletteShortcut({ key: "j", ctrlKey: true, metaKey: false, altKey: false }),
    ).toBe(false);
  });

  it("renders actions, destinations and settings with keybinding hints", () => {
    renderPalette();
    const dialog = screen.getByRole("dialog", { name: "Command palette" });
    expect(dialog).toBeTruthy();
    expect(screen.getByPlaceholderText(/Search actions/)).toBeTruthy();
    expect(screen.getByText("Actions")).toBeTruthy();
    expect(screen.getByText("Navigate")).toBeTruthy();
    expect(screen.getByText("Agents")).toBeTruthy();
    expect(screen.getAllByText("Settings").length).toBeGreaterThan(0);
    expect(screen.getByText("New thread")).toBeTruthy();
    expect(screen.getByText(`${modKey()}N`)).toBeTruthy();
    expect(screen.getByText("Ctrl+O")).toBeTruthy();
    expect(screen.getByText("↑↓ navigate")).toBeTruthy();
    expect(screen.getByText("↵ select")).toBeTruthy();
    expect(screen.getByText("esc close")).toBeTruthy();
  });

  it("exposes real bindings via aria-keyshortcuts on bound palette rows only", () => {
    renderPalette();

    expect(optionFor("Open Settings").getAttribute("aria-keyshortcuts")).toBe(
      "Control+,",
    );
    expect(optionFor("New thread").getAttribute("aria-keyshortcuts")).toBe(
      "Control+N",
    );
    expect(optionFor("Open project folder").getAttribute("aria-keyshortcuts")).toBe(
      "Control+Shift+O",
    );
    expect(optionFor("Toggle review panel").getAttribute("aria-keyshortcuts")).toBe(
      "Control+Shift+B",
    );
    expect(optionFor("Cycle transcript detail").getAttribute("aria-keyshortcuts")).toBe(
      "Control+O",
    );
    // Destinations and unbound actions never invent a shortcut.
    expect(optionFor("Agents").getAttribute("aria-keyshortcuts")).toBeNull();
  });

  it("reflects remapped keybindings in palette aria-keyshortcuts", () => {
    expect(setKeybinding("action.new-thread", "Mod+Shift+N")).toMatchObject({
      ok: true,
    });
    renderPalette();

    expect(optionFor("New thread").getAttribute("aria-keyshortcuts")).toBe(
      "Control+Shift+N",
    );
  });

  it("omits aria-keyshortcuts on disabled palette rows", () => {
    renderPalette({ context: makeContext({ project: null }) });

    expect(optionFor("New thread").getAttribute("aria-keyshortcuts")).toBeNull();
  });

  it("filters with fuzzy scoring and runs a destination command", async () => {
    const { props, context } = renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Agnts" } });
    await waitFor(() => expect(screen.queryByText("Control Plane")).toBeNull());
    fireEvent.click(screen.getByText("Agents"));
    expect(context.navigate).toHaveBeenCalledWith("agents");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("opens with the first available option active", async () => {
    renderPalette();
    const input = screen.getByRole("combobox");
    const listbox = screen.getByRole("listbox", { name: "Suggestions" });

    await waitFor(() => {
      const activeId = listbox.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const active = document.getElementById(activeId ?? "");
      expect(active?.getAttribute("role")).toBe("option");
      expect(active?.getAttribute("aria-selected")).toBe("true");
    });

    const firstAvailable = Array.from(
      document.querySelectorAll<HTMLElement>('[cmdk-item=""]'),
    ).find((item) => item.getAttribute("aria-disabled") !== "true");
    expect(firstAvailable).toBeTruthy();
    const activeId = listbox.getAttribute("aria-activedescendant");
    expect(activeId).toBe(firstAvailable?.id);
    expect(input.getAttribute("aria-activedescendant")).toBe(activeId);
  });

  it("keeps an active option after filtering", async () => {
    renderPalette();
    const input = screen.getByRole("combobox");
    const listbox = screen.getByRole("listbox", { name: "Suggestions" });

    fireEvent.change(input, { target: { value: "Agents" } });
    await waitFor(() => expect(screen.queryByText("Control Plane")).toBeNull());

    await waitFor(() => {
      const activeId = listbox.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const active = document.getElementById(activeId ?? "");
      expect(active?.getAttribute("role")).toBe("option");
      expect(active?.getAttribute("aria-selected")).toBe("true");
      expect(active?.getAttribute("aria-disabled")).not.toBe("true");
      const visibleOptions = Array.from(
        document.querySelectorAll<HTMLElement>('[cmdk-item=""]'),
      ).filter((item) => item.getAttribute("aria-disabled") !== "true");
      expect(visibleOptions.length).toBeGreaterThan(0);
      expect(active).toBe(visibleOptions[0]);
    });
  });

  it("opens a settings section and closes", async () => {
    const { props, context } = renderPalette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "General" } });
    await waitFor(() => expect(screen.getByText("General")).toBeTruthy());
    fireEvent.click(screen.getByText("General"));
    expect(context.openSettings).toHaveBeenCalledWith("general");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("runs the new-thread handler after typing 'new thread'", async () => {
    const { props, context } = renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "new thread" } });
    await waitFor(() => expect(screen.getByText("New thread")).toBeTruthy());
    fireEvent.click(screen.getByText("New thread"));
    expect(context.createThread).toHaveBeenCalledWith("code");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("shows a disabled reason instead of running an unavailable command", () => {
    const context = makeContext({ project: null });
    renderPalette({ context });
    expect(screen.getAllByText("Open a project first.").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText("New thread"));
    expect(context.createThread).not.toHaveBeenCalled();
  });

  it("records recent commands and shows them on the next open", async () => {
    const first = renderPalette();
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "Increase font size" },
    });
    await waitFor(() => expect(screen.getByText("Increase font size")).toBeTruthy());
    fireEvent.click(screen.getByText("Increase font size"));
    expect(first.context.setFontSize).toHaveBeenCalledWith(15);
    expect(
      JSON.parse(localStorage.getItem(RECENT_COMMANDS_STORAGE_KEY) ?? "[]"),
    ).toContain("appearance.font-increase");

    first.unmount();
    __resetDialogsForTests();
    renderPalette();
    expect(screen.getByText("Recent")).toBeTruthy();
    expect(screen.getAllByText("Increase font size").length).toBeGreaterThan(1);
  });

  it("lists recent Sessions and selects one", () => {
    const onSelectThread = vi.fn();
    const { props } = renderPalette({
      recentThreads: [thread],
      onSelectThread,
    });
    const recentHeading = screen.getByText("Recent");
    const recentGroup = recentHeading.closest("[cmdk-group]") as HTMLElement;
    fireEvent.click(within(recentGroup).getByText("Recovered task"));
    expect(onSelectThread).toHaveBeenCalledWith("thread-1");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("shows an empty state when nothing matches", async () => {
    renderPalette();
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "zzzzzz" },
    });
    await waitFor(() =>
      expect(screen.getByText("No matching commands.")).toBeTruthy(),
    );
    expect(screen.getByText(/Try “new thread”/)).toBeTruthy();
  });

  it("closes on Escape through the shared dialog Escape layer", () => {
    const { props } = renderPalette();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalled();
  });

  it("renders nothing while closed", () => {
    renderPalette({ open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("searches workspace files with fuzzy ranking, debounces, and opens the selection", async () => {
    const entries: FileEntry[] = [
      {
        path: "src/app.tsx",
        name: "app.tsx",
        kind: "file",
        size: 1,
        modifiedAt: null,
        hidden: false,
      },
      {
        path: "src/features/app-shell.tsx",
        name: "app-shell.tsx",
        kind: "file",
        size: 1,
        modifiedAt: null,
        hidden: false,
      },
      {
        path: "README.md",
        name: "README.md",
        kind: "file",
        size: 1,
        modifiedAt: null,
        hidden: false,
      },
      {
        path: "src",
        name: "src",
        kind: "directory",
        size: 1,
        modifiedAt: null,
        hidden: false,
      },
    ];
    const search = vi.fn((query: string) =>
      searchWorkspaceFiles(entries, query),
    );
    const onSelectFile = vi.fn();
    const { props } = renderPalette({
      fileProvider: { search },
      onSelectFile,
    });
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.change(input, { target: { value: "ap" } });
    fireEvent.change(input, { target: { value: "app" } });
    expect(search).not.toHaveBeenCalled();
    await waitForProvider(() => expect(search).toHaveBeenCalledWith("app"));
    expect(search).toHaveBeenCalledTimes(1);
    await waitForProvider(() => expect(screen.getByText("Files")).toBeTruthy());
    const items = Array.from(
      document.querySelectorAll<HTMLElement>('[data-provider="file"]'),
    );
    expect(items.map((item) => item.textContent)).toEqual([
      "src/app.tsxFile",
      "src/features/app-shell.tsxFile",
    ]);
    fireEvent.click(screen.getByText("src/app.tsx"));
    expect(onSelectFile).toHaveBeenCalledWith("src/app.tsx");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("searches Sessions by title and id and switches to the selection", async () => {
    const secondThread: Thread = {
      ...thread,
      id: "thread-2",
      title: "Deployment checklist",
      updatedAt: "2026-12-19T03:00:00Z",
    };
    const onSelectThread = vi.fn();
    const { props } = renderPalette({
      sessionProvider: createSessionSearchProvider([thread, secondThread]),
      onSelectThread,
    });
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "thread-2" } });
    await waitForProvider(() => expect(screen.getByText("Sessions")).toBeTruthy());
    await waitForProvider(() =>
      expect(screen.getByText("Deployment checklist")).toBeTruthy(),
    );
    fireEvent.click(screen.getByText("Deployment checklist"));
    expect(onSelectThread).toHaveBeenCalledWith("thread-2");
    expect(props.onClose).toHaveBeenCalledTimes(1);

    cleanup();
    __resetDialogsForTests();
    __resetEscapeLayersForTests();
    const titleSelect = vi.fn();
    renderPalette({
      sessionProvider: createSessionSearchProvider([thread, secondThread]),
      onSelectThread: titleSelect,
    });
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "Recovered" },
    });
    await waitForProvider(() =>
      expect(screen.getByText("Recovered task")).toBeTruthy(),
    );
    fireEvent.click(screen.getByText("Recovered task"));
    expect(titleSelect).toHaveBeenCalledWith("thread-1");
  }, 15_000);

  it("navigates provider results with arrow keys and Enter", async () => {
    const entries: FileEntry[] = [
      {
        path: "src/app.tsx",
        name: "app.tsx",
        kind: "file",
        size: 1,
        modifiedAt: null,
        hidden: false,
      },
      {
        path: "src/features/app-shell.tsx",
        name: "app-shell.tsx",
        kind: "file",
        size: 1,
        modifiedAt: null,
        hidden: false,
      },
    ];
    const onSelectFile = vi.fn();
    renderPalette({
      fileProvider: {
        search: (query: string) => searchWorkspaceFiles(entries, query),
      },
      onSelectFile,
    });
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "app" } });
    await waitForProvider(() =>
      expect(screen.getByText("src/app.tsx")).toBeTruthy(),
    );
    const first = screen.getByText("src/app.tsx").closest("[cmdk-item]");
    const second = screen
      .getByText("src/features/app-shell.tsx")
      .closest("[cmdk-item]");
    await waitForProvider(() => expect(first?.getAttribute("aria-selected")).toBe("true"));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    await waitForProvider(() => expect(second?.getAttribute("aria-selected")).toBe("true"));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectFile).toHaveBeenCalledWith("src/features/app-shell.tsx");
  }, 15_000);

  it("shows an explicit status when the file index fails", async () => {
    renderPalette({
      fileProvider: {
        search: async () => {
          throw new Error("offline");
        },
      },
    });
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "app" },
    });
    await waitForProvider(() =>
      expect(screen.getByText("File index is unavailable.")).toBeTruthy(),
    );
    expect(screen.getByText("Files")).toBeTruthy();
  }, 15_000);

  it("does not query providers for an empty or whitespace query", async () => {
    const fileSearch = vi.fn(() => []);
    const sessionSearch = vi.fn(() => []);
    renderPalette({
      fileProvider: { search: fileSearch },
      sessionProvider: { search: sessionSearch },
    });
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "   " } });
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(fileSearch).not.toHaveBeenCalled();
    expect(sessionSearch).not.toHaveBeenCalled();
    expect(document.querySelectorAll("[data-provider]")).toHaveLength(0);
    expect(screen.queryByText("Files")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeTruthy();
  }, 15_000);

  it("clears session results gracefully when the session provider fails", async () => {
    const sessionSearch = vi.fn(async () => {
      throw new Error("offline");
    });
    renderPalette({
      sessionProvider: { search: sessionSearch },
      onSelectThread: vi.fn(),
    });
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "zzzzzz" },
    });
    await waitForProvider(() =>
      expect(sessionSearch).toHaveBeenCalledWith("zzzzzz"),
    );
    await waitForProvider(() =>
      expect(screen.getByText("No matching commands.")).toBeTruthy(),
    );
    expect(document.querySelectorAll('[data-provider="session"]')).toHaveLength(0);
    expect(screen.queryByText("Recovered task")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeTruthy();
  }, 15_000);

  it("handles a provider that throws synchronously", async () => {
    renderPalette({
      fileProvider: {
        search: () => {
          throw new Error("boom");
        },
      },
      sessionProvider: {
        search: () => {
          throw new Error("boom");
        },
      },
    });
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "app" },
    });
    await waitForProvider(() =>
      expect(screen.getByText("File index is unavailable.")).toBeTruthy(),
    );
    expect(document.querySelectorAll('[data-provider="session"]')).toHaveLength(0);
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeTruthy();
  }, 15_000);

  it("renders provider search at 320, 768 and 1440 widths", async () => {
    const entries: FileEntry[] = [
      {
        path: "src/app.tsx",
        name: "app.tsx",
        kind: "file",
        size: 1,
        modifiedAt: null,
        hidden: false,
      },
    ];
    for (const width of [320, 768, 1440]) {
      window.innerWidth = width;
      const view = renderPalette({
        fileProvider: {
          search: (query: string) => searchWorkspaceFiles(entries, query),
        },
      });
      fireEvent.change(screen.getByRole("combobox"), {
        target: { value: "app" },
      });
      await waitForProvider(() => expect(screen.getByText("src/app.tsx")).toBeTruthy());
      expect(
        screen.getByRole("dialog", { name: "Command palette" }),
      ).toBeTruthy();
      expect(screen.getByText("Files")).toBeTruthy();
      expect(screen.getByText("↑↓ navigate")).toBeTruthy();
      view.unmount();
      cleanup();
      __resetDialogsForTests();
      __resetEscapeLayersForTests();
    }
  }, 15_000);
});
