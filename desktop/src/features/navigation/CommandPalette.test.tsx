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
import { __resetDialogsForTests } from "../../components/dialogStack";
import type { Project, Thread } from "../../generated/app-server";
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

  it("filters with fuzzy scoring and runs a destination command", async () => {
    const { props, context } = renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Agnts" } });
    await waitFor(() => expect(screen.queryByText("Control Plane")).toBeNull());
    fireEvent.click(screen.getByText("Agents"));
    expect(context.navigate).toHaveBeenCalledWith("agents");
    expect(props.onClose).toHaveBeenCalledTimes(1);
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
});
