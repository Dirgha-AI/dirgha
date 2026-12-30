import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Project, Thread } from "../../generated/app-server";
import { modKey } from "../../platform/modKey";
import {
  COMMANDS,
  RECENT_COMMANDS_STORAGE_KEY,
  readRecentCommandIds,
  rememberRecentCommand,
  resolveCommands,
  type CommandContext,
} from "./commands";

const project: Project = {
  id: "proj-1",
  canonicalPath: "/workspace/demo",
  displayName: "Demo",
  trustState: "untrusted",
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
    settingsOpen: true,
    configPath: "/tmp/dirgha-config.json",
    project,
    thread,
    transcriptMode: "normal",
    theme: "system",
    hasImportedTheme: true,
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

beforeEach(() => {
  localStorage.clear();
});

describe("command registry", () => {
  it("has unique ids and a runnable definition for every command", () => {
    const ids = COMMANDS.map((command) => command.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(COMMANDS.length).toBeGreaterThanOrEqual(50);
    for (const command of COMMANDS) {
      expect(command.id.trim().length).toBeGreaterThan(0);
      expect(command.title.trim().length).toBeGreaterThan(0);
      expect(typeof command.run).toBe("function");
    }
  });

  it("exposes at least 40 reachable commands in a full context", () => {
    const resolved = resolveCommands(makeContext());
    const available = resolved.filter((command) => command.available);
    expect(available.length).toBeGreaterThanOrEqual(40);
    for (const command of available) {
      expect(command.disabledReason).toBeNull();
    }
  });

  it("gives every disabled command a non-empty reason", () => {
    const resolved = resolveCommands(
      makeContext({
        destination: "automations",
        narrow: true,
        busy: false,
        settingsOpen: false,
        configPath: null,
        project: null,
        thread: null,
        hasImportedTheme: false,
        fontSize: 22,
        clipboardAvailable: false,
      }),
    );
    const disabled = resolved.filter((command) => !command.available);
    expect(disabled.length).toBeGreaterThan(10);
    for (const command of disabled) {
      expect(command.disabledReason?.trim().length ?? 0).toBeGreaterThan(0);
    }
    const reasonFor = (id: string) =>
      resolved.find((command) => command.id === id)?.disabledReason;
    expect(reasonFor("action.new-thread")).toBe("Open a project first.");
    expect(reasonFor("action.archive-thread")).toBe("Open a Session first.");
    // Git & PRs is backed by the Session's local git/pull-request RPCs, so the
    // palette must open it rather than claim it does not exist.
    const gitPrs = resolved.find((command) => command.id === "settings.git-prs");
    expect(gitPrs?.available).toBe(true);
    expect(reasonFor("settings.git-prs")).toBeFalsy();
    expect(reasonFor("appearance.theme.imported")).toBe(
      "No imported theme is available yet.",
    );
    expect(reasonFor("action.copy-session-id")).toBe(
      "Clipboard is not available in this window.",
    );
    expect(reasonFor("action.close-settings")).toBe("Settings are not open.");
    expect(reasonFor("view.toggle-sidebar")).toBe(
      "The navigation pane is a drawer at this window width.",
    );
    expect(reasonFor("appearance.font-increase")).toBe(
      "Font size is already at its maximum (22px).",
    );
  });

  it("disables archive and delete while a Session is active", () => {
    const resolved = resolveCommands(
      makeContext({ thread: { ...thread, status: "running" } }),
    );
    for (const id of ["action.archive-thread", "action.delete-thread"]) {
      const command = resolved.find((candidate) => candidate.id === id);
      expect(command?.available).toBe(false);
      expect(command?.disabledReason).toBe(
        "Stop active work before archiving or deleting this Session.",
      );
    }
  });

  it("routes each command family to its handler", () => {
    const context = makeContext();
    const run = (id: string) => {
      const command = resolveCommands(context).find(
        (candidate) => candidate.id === id,
      );
      expect(command?.available).toBe(true);
      void command?.run();
    };
    run("nav.agents");
    expect(context.navigate).toHaveBeenCalledWith("agents");
    run("settings.general");
    expect(context.openSettings).toHaveBeenCalledWith("general");
    run("action.new-thread");
    expect(context.createThread).toHaveBeenCalledWith("code");
    run("action.new-paper");
    expect(context.createThread).toHaveBeenCalledWith("paper");
    run("action.fork-thread");
    expect(context.forkThread).toHaveBeenCalledTimes(1);
    run("action.rename-thread");
    expect(context.renameThread).toHaveBeenCalledTimes(1);
    run("action.archive-thread");
    expect(context.archiveThread).toHaveBeenCalledTimes(1);
    run("action.delete-thread");
    expect(context.deleteThread).toHaveBeenCalledTimes(1);
    run("action.trust-project");
    expect(context.trustProject).toHaveBeenCalledTimes(1);
    run("action.copy-session-id");
    expect(context.copyText).toHaveBeenCalledWith("thread-1");
    run("action.copy-workspace-path");
    expect(context.copyText).toHaveBeenCalledWith("/workspace/demo");
    run("action.copy-config-path");
    expect(context.copyText).toHaveBeenCalledWith("/tmp/dirgha-config.json");
    run("action.open-config-file");
    expect(context.openConfigFile).toHaveBeenCalledTimes(1);
    run("action.handoff-session");
    expect(context.openHandoff).toHaveBeenCalledTimes(1);
    run("view.inspector.changes");
    expect(context.openInspector).toHaveBeenCalledWith("changes");
    run("appearance.theme.dark");
    expect(context.setTheme).toHaveBeenCalledWith("dark");
    run("appearance.font-increase");
    expect(context.setFontSize).toHaveBeenCalledWith(15);
    run("view.transcript.summary");
    expect(context.setTranscriptMode).toHaveBeenCalledWith("summary");
  });

  it("advertises existing keybindings on the commands that match them", () => {
    const resolved = resolveCommands(makeContext());
    const keybinding = (id: string) =>
      resolved.find((command) => command.id === id)?.keybinding;
    expect(keybinding("action.new-thread")).toBe(`${modKey()}N`);
    expect(keybinding("view.transcript-cycle")).toBe("Ctrl+O");
    expect(keybinding("nav.agents")).toBeUndefined();
  });
});

describe("recent command storage", () => {
  it("dedupes, keeps the newest first and caps the list", () => {
    let ids: string[] = [];
    for (const id of ["a", "b", "c", "d", "e", "f", "g", "c"]) {
      ids = rememberRecentCommand(id, ids);
    }
    expect(ids).toEqual(["c", "g", "f", "e", "d", "b"]);
    expect(readRecentCommandIds()).toEqual(ids);
  });

  it("ignores malformed storage", () => {
    localStorage.setItem(RECENT_COMMANDS_STORAGE_KEY, "{not json");
    expect(readRecentCommandIds()).toEqual([]);
    localStorage.setItem(RECENT_COMMANDS_STORAGE_KEY, JSON.stringify([1, "", "ok"]));
    expect(readRecentCommandIds()).toEqual(["ok"]);
  });
});
