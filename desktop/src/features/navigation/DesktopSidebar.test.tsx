/**
 * Sidebar keyboard ownership: Ctrl/Cmd+K belongs to the shell dispatcher
 * (`useCommandKeybindings`), not the sidebar, so the palette always opens
 * deterministically. The sidebar keeps its own New Session chord and its
 * Sessions-search Escape handling.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { setKeybinding } from "../../app/settings/keybindings";
import { useCommandKeybindings } from "../../app/useCommandKeybindings";
import type { Project, Thread } from "../../generated/app-server";
import { modKey } from "../../platform/modKey";
import type { SidecarStatus } from "../../rpc/contracts";
import { DesktopSidebar } from "./DesktopSidebar";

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

const readyRuntime: SidecarStatus = {
  phase: "ready",
  message: null,
  launchSource: "test",
  serverInfo: null,
};

const noop = () => undefined;
const asyncNoop = async () => undefined;

function renderSidebar(
  options: {
    palette?: () => void;
    query?: string;
    onQueryChange?: (query: string) => void;
    onCreateThread?: () => void;
    drawer?: "open" | "closed";
    onRevealDrawer?: () => void;
  } = {},
) {
  const palette = options.palette ?? vi.fn();
  const onQueryChange = options.onQueryChange ?? vi.fn();
  const onCreateThread = options.onCreateThread ?? vi.fn();
  const onRevealDrawer = options.onRevealDrawer ?? vi.fn();

  function Harness() {
    // Mirrors App: the shell dispatcher and the sidebar are mounted together.
    // Child effects register the sidebar listener first, which is the order
    // that used to make precedence depend on listener registration.
    useCommandKeybindings({ "nav.command-palette": palette });
    return (
      <DesktopSidebar
        projects={[project]}
        threads={[thread]}
        selectedProjectId={project.id}
        selectedThreadId={null}
        query={options.query ?? ""}
        busy={false}
        runtime={readyRuntime}
        destination="threads"
        settingsOpen={false}
        drawer={options.drawer}
        inert={false}
        onRevealDrawer={onRevealDrawer}
        onOpenCommandPalette={palette}
        onDestination={noop}
        onOpenSettings={noop}
        onQueryChange={onQueryChange}
        onOpenProject={noop}
        onSelectProject={noop}
        onCreateThread={onCreateThread}
        onSelectThread={noop}
        onRenameThread={asyncNoop}
        onArchiveThread={asyncNoop}
        onDeleteThread={asyncNoop}
      />
    );
  }

  render(<Harness />);
  return { palette, onQueryChange, onCreateThread, onRevealDrawer };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("DesktopSidebar keyboard routing", () => {
  it("lets the shell dispatcher own Ctrl+K: palette opens once, search stays unfocused", () => {
    const { palette, onRevealDrawer } = renderSidebar({ drawer: "closed" });
    const search = screen.getByRole("textbox", { name: "Search Sessions" });

    const event = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(event);

    expect(palette).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(search);
    expect(onRevealDrawer).not.toHaveBeenCalled();
  });

  it("does not advertise Ctrl+K on the Sessions search field", () => {
    renderSidebar();
    const search = screen.getByRole("textbox", { name: "Search Sessions" });
    expect(search.closest("label")?.querySelector("kbd")).toBeNull();
  });

  it("leaves Ctrl+K inside the Sessions search field to the input", () => {
    const { palette } = renderSidebar();
    const search = screen.getByRole("textbox", { name: "Search Sessions" });
    search.focus();

    fireEvent.keyDown(search, { key: "k", ctrlKey: true });

    expect(palette).not.toHaveBeenCalled();
  });

  it("keeps New Session on the sidebar's own chord", () => {
    const onCreateThread = vi.fn();
    renderSidebar({ onCreateThread });

    const event = new KeyboardEvent("keydown", {
      key: "n",
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(event);

    expect(onCreateThread).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("exposes the real global bindings via aria-keyshortcuts on sidebar actions", () => {
    renderSidebar();

    const newSession = screen.getByRole("button", { name: /New Session/ });
    expect(newSession.getAttribute("aria-keyshortcuts")).toBe("Control+N");
    const palette = screen.getByRole("button", { name: /Command palette/ });
    // WCAG 2.5.3: the visible shortcut hint is part of the accessible name.
    expect(palette.textContent).toContain(`${modKey()}K`);
    expect(palette.getAttribute("aria-keyshortcuts")).toBe("Control+K");
    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("Control+,");
    const openProject = screen.getByRole("button", {
      name: "Open project folder",
    });
    expect(openProject.getAttribute("aria-keyshortcuts")).toBe(
      "Control+Shift+O",
    );

    // Ctrl/Cmd+K is owned by the shell dispatcher, not the search input.
    const search = screen.getByRole("textbox", { name: "Search Sessions" });
    expect(search.getAttribute("aria-keyshortcuts")).toBeNull();
  });

  it("reflects remapped keybindings in aria-keyshortcuts", () => {
    expect(setKeybinding("nav.settings", "Mod+Shift+,")).toMatchObject({ ok: true });
    expect(setKeybinding("action.open-project", "Mod+Alt+O")).toMatchObject({
      ok: true,
    });
    renderSidebar();

    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+,");
    const openProject = screen.getByRole("button", {
      name: "Open project folder",
    });
    expect(openProject.getAttribute("aria-keyshortcuts")).toBe("Control+Alt+O");
  });

  it("clears and blurs Sessions search on Escape without dismissing an outer layer", () => {
    const onQueryChange = vi.fn();
    renderSidebar({ query: "recovered", onQueryChange });
    const search = screen.getByRole("textbox", { name: "Search Sessions" });
    search.focus();

    const notPrevented = fireEvent.keyDown(search, { key: "Escape" });

    expect(notPrevented).toBe(false);
    expect(onQueryChange).toHaveBeenCalledWith("");
    expect(document.activeElement).not.toBe(search);
  });
});
