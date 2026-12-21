/**
 * Dependency-free semantic accessibility checks for the two main desktop
 * overlays. There is no axe-core / vitest-axe / jest-axe in desktop
 * devDependencies (see docs/experience/A11Y-AXE-PLAN.md), so this suite pins
 * the roles, accessible names, modal flags and ARIA wiring that the existing
 * SettingsDialog and CommandPalette tests do not assert. It is not an axe
 * sweep and does not replace the proposed axe-core test or a browser audit.
 */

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
import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { __resetDialogsForTests } from "../../components/dialogStack";
import type {
  Project,
  SettingsSnapshot,
  Thread,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { CommandPalette } from "../navigation/CommandPalette";
import type { CommandContext } from "../navigation/commands";
import { SettingsDialog } from "../settings/SettingsDialog";

const settings: SettingsSnapshot = {
  configPath: "/tmp/deepcode_config.json",
  configRevision: "rev-test",
  agents: {
    defaults: { model: "test-model", maxTokens: 8192 },
  },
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
  models: [
    {
      id: "test-model",
      contextWindow: 200000,
      maxOutputTokens: 16384,
      source: "catalog",
    },
  ],
};

const project: Project = {
  id: "proj-1",
  canonicalPath: "/workspace/demo-repo",
  displayName: "Demo repo",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
  lastOpenedAt: "2026-12-07T00:00:00.000Z",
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
  workspacePath: "/workspace/demo-repo",
  worktreePath: null,
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
  archivedAt: null,
};

function fakeRuntime(): ClientRuntime {
  const emptyCatalogByMethod: Record<string, unknown> = {
    "preset/list": { presets: [] },
    "provider/list": {
      connections: [],
      templates: [],
      configPath: "",
      credentialPath: "",
    },
    "skills/list": {
      skills: [],
      warnings: [],
      catalogRevision: "",
      authoringSkillId: null,
    },
    "plugins/list": { plugins: [], diagnostics: [], revision: "" },
  };
  return {
    request: vi.fn(async (method: string) => emptyCatalogByMethod[method] ?? {}),
    onNotification: vi.fn(async () => () => {}),
    onStatus: vi.fn(async () => () => {}),
    onLog: vi.fn(async () => () => {}),
    status: vi.fn(async () => ({ phase: "ready", serverInfo: {} })),
    restart: vi.fn(async () => ({ phase: "ready", serverInfo: {} })),
    pickDirectory: vi.fn(async () => null),
    pickFile: vi.fn(async () => null),
    pickContextFiles: vi.fn(async () => []),
    openPath: vi.fn(async () => {}),
    exportDiagnostics: vi.fn(async () => null),
    checkForUpdate: vi.fn(async () => null),
    installUpdate: vi.fn(async () => {}),
  } as unknown as ClientRuntime;
}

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

async function renderSettingsDialog() {
  render(
    <SettingsDialog
      runtime={fakeRuntime()}
      project={project}
      settings={settings}
      busy={false}
      onRefresh={vi.fn(async () => {})}
      onUpdate={vi.fn(async () => true)}
      onClose={vi.fn()}
    />,
  );
  return screen.findByRole("dialog", { name: "Settings" }, { timeout: 5_000 });
}

function renderPalette(context: CommandContext = makeContext()) {
  return render(
    <CommandPalette open onClose={vi.fn()} context={context} />,
  );
}

beforeAll(() => {
  initI18n();
  if (!("ResizeObserver" in globalThis)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (
      globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }
    ).ResizeObserver = ResizeObserverStub;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

beforeEach(async () => {
  await __setLocaleForTests("en");
  localStorage.clear();
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${window.location.search}`,
  );
});

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
});

describe("SettingsDialog semantic roles and names", () => {
  it("marks the dialog modal and points aria-labelledby at its level-one heading", async () => {
    const dialog = await renderSettingsDialog();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("settings-dialog-title");
    const heading = screen.getByRole("heading", { level: 1, name: "Settings" });
    expect(heading.id).toBe("settings-dialog-title");
    expect(
      within(dialog).getByRole("navigation", { name: "Settings sections" }),
    ).toBeTruthy();
  });

  it("exposes a named Clear search button that resets the query and restores focus", async () => {
    const dialog = await renderSettingsDialog();
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "savvy" } });
    expect(
      within(dialog).getByRole("listbox", { name: "Settings search results" }),
    ).toBeTruthy();

    const clear = within(dialog).getByRole("button", { name: "Clear search" });
    expect(clear.getAttribute("type")).toBe("button");
    fireEvent.click(clear);

    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    expect(
      within(dialog).queryByRole("button", { name: "Clear search" }),
    ).toBeNull();
  });
});

describe("CommandPalette semantic roles and names", () => {
  it("wires the search combobox to a named listbox and the active option inside a modal dialog", async () => {
    renderPalette();
    const dialog = screen.getByRole("dialog", { name: "Command palette" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");

    // cmdk sets aria-labelledby on the input to its own hidden label, so the
    // combobox's computed name is the <Command label> value.
    const input = screen.getByRole("combobox", { name: "Command palette" });
    const listbox = screen.getByRole("listbox", { name: "Suggestions" });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);

    // Opening the palette clears the controlled selection, so cmdk does not
    // mark an active option until the first keyboard move. ArrowDown activates
    // the first option; the active descendant must then point at it.
    fireEvent.keyDown(input, { key: "ArrowDown" });

    await waitFor(
      () => {
        const activeId = listbox.getAttribute("aria-activedescendant");
        expect(activeId).toBeTruthy();
        const active = document.getElementById(activeId ?? "");
        expect(active?.getAttribute("role")).toBe("option");
        expect(active?.getAttribute("aria-selected")).toBe("true");
      },
      { timeout: 5_000 },
    );
  }, 15_000);

  it("exposes named command groups as option lists and marks unavailable commands aria-disabled", () => {
    renderPalette(makeContext({ project: null }));
    const actions = screen.getByRole("group", { name: "Actions" });
    expect(within(actions).getAllByRole("option").length).toBeGreaterThan(0);
    expect(screen.getByRole("group", { name: "Navigate" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Settings" })).toBeTruthy();

    const newThread = within(actions).getByRole("option", {
      name: /New thread/,
    });
    expect(newThread.getAttribute("aria-disabled")).toBe("true");
    expect(newThread.textContent).toContain("Open a project first.");
  });
});
