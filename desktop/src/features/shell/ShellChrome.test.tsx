import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { setKeybinding } from "../../app/settings/keybindings";
import { useDesktopUi } from "../../app/useDesktopUi";
import type { Project, Thread } from "../../generated/app-server";
import type { SidecarStatus } from "../../rpc/contracts";
import { PaneControls } from "./PaneControls";
import { StatusBar } from "./StatusBar";
import { TabStrip } from "./TabStrip";

beforeEach(() => {
  window.localStorage.clear();
  initI18n();
  __setLocaleForTests("en");
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

function makeThread(
  overrides: Partial<Thread> & Pick<Thread, "id" | "title" | "status">,
): Thread {
  return {
    projectId: "project-1",
    parentThreadId: null,
    mode: "code",
    model: null,
    connectionId: null,
    reasoningEffort: null,
    contextWindow: null,
    accessPresetOverride: null,
    workspacePath: "/repo/app",
    worktreePath: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    archivedAt: null,
    ...overrides,
  } as Thread;
}

const running = makeThread({
  id: "thread-running",
  title: "Running session",
  status: "running",
  updatedAt: "2026-12-02T00:00:00Z",
});
const waiting = makeThread({
  id: "thread-waiting",
  title: "Waiting session",
  status: "waiting",
  updatedAt: "2026-12-01T12:00:00Z",
});
const failed = makeThread({
  id: "thread-failed",
  title: "Failed session",
  status: "failed",
  updatedAt: "2026-12-01T06:00:00Z",
});
const idle = makeThread({
  id: "thread-idle",
  title: "Idle session",
  status: "idle",
  updatedAt: "2026-12-01T00:00:00Z",
});
const archived = makeThread({
  id: "thread-archived",
  title: "Archived session",
  status: "idle",
  updatedAt: "2026-12-03T00:00:00Z",
  archivedAt: "2026-12-03T01:00:00Z",
});

const project = {
  id: "project-1",
  canonicalPath: "/home/salik/repo",
  displayName: "Repo",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  lastOpenedAt: "2026-12-01T00:00:00Z",
} as Project;

const readyRuntime: SidecarStatus = {
  phase: "ready",
  message: null,
  launchSource: "test",
  serverInfo: null,
};

/** A tab's accessible name starts with its status dot's label ("idle Idle
 *  session"), so match the title it ends with. */
function tabByTitle(title: string): HTMLElement {
  return screen.getByRole("tab", { name: new RegExp(`${title}$`) });
}

describe("TabStrip", () => {
  it("paints each tab's live status as a labelled dot, newest first", () => {
    render(
      <TabStrip
        threads={[idle, failed, waiting, running, archived]}
        selectedThreadId={running.id}
        busy={false}
        onSelectThread={vi.fn()}
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Running session",
      "Waiting session",
      "Failed session",
      "Idle session",
    ]);

    const expectations: Array<[string, string]> = [
      ["Running session", "running"],
      ["Waiting session", "waiting"],
      ["Failed session", "failed"],
      ["Idle session", "idle"],
    ];
    for (const [title, status] of expectations) {
      const dot = tabByTitle(title).querySelector("[data-status]");
      expect(dot?.getAttribute("data-status")).toBe(status);
      expect(dot?.getAttribute("aria-label")).toBe(status);
    }
  });

  it("marks the selected tab and reports clicks on the others", () => {
    const onSelectThread = vi.fn();
    render(
      <TabStrip
        threads={[running, idle]}
        selectedThreadId={idle.id}
        busy={false}
        onSelectThread={onSelectThread}
      />,
    );

    expect(screen.getByRole("tablist").getAttribute("aria-busy")).toBe("false");
    expect(tabByTitle("Idle session").getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(tabByTitle("Running session").getAttribute("aria-selected")).toBe(
      "false",
    );

    fireEvent.click(tabByTitle("Running session"));
    expect(onSelectThread).toHaveBeenCalledWith(running.id);
  });

  it("offers a new tab beside the Session tabs", () => {
    const onCreateThread = vi.fn();
    render(
      <TabStrip
        threads={[idle]}
        selectedThreadId={idle.id}
        busy={false}
        onSelectThread={vi.fn()}
        onCreateThread={onCreateThread}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    expect(onCreateThread).toHaveBeenCalledTimes(1);
  });

  it("keeps the tablist tabs-only and the new-tab button beside it", () => {
    render(
      <TabStrip
        threads={[running, idle]}
        selectedThreadId={running.id}
        busy={false}
        onSelectThread={vi.fn()}
        onCreateThread={vi.fn()}
      />,
    );

    const tablist = screen.getByRole("tablist", { name: "Open Sessions" });
    // Every element inside the tablist is a tab (aria-required-children).
    expect(
      Array.from(tablist.querySelectorAll("[role]")).map((element) =>
        element.getAttribute("role"),
      ),
    ).toEqual(["tab", "tab"]);
    expect(within(tablist).getAllByRole("tab")).toHaveLength(2);
    expect(tablist.querySelector("button:not([role='tab'])")).toBeNull();

    // The new-tab button lives beside the tablist, not inside it.
    const newTab = screen.getByRole("button", { name: "New tab" });
    expect(tablist.contains(newTab)).toBe(false);
    expect(newTab.previousElementSibling).toBe(tablist);
    expect(newTab.getAttribute("aria-keyshortcuts")).toBe("Control+N");
  });

  it("exposes the real global new-Session binding on the new-tab button", () => {
    render(
      <TabStrip
        threads={[idle]}
        selectedThreadId={idle.id}
        busy={false}
        onSelectThread={vi.fn()}
        onCreateThread={vi.fn()}
      />,
    );

    expect(
      screen
        .getByRole("button", { name: "New tab" })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("Control+N");
  });

  it("reflects a remapped new-Session chord on the new-tab button", () => {
    expect(setKeybinding("action.new-thread", "Mod+Alt+N")).toMatchObject({
      ok: true,
    });
    render(
      <TabStrip
        threads={[idle]}
        selectedThreadId={idle.id}
        busy={false}
        onSelectThread={vi.fn()}
        onCreateThread={vi.fn()}
      />,
    );

    expect(
      screen
        .getByRole("button", { name: "New tab" })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("Control+Alt+N");
  });

  it("marks the strip busy and disables every tab action", () => {
    const onSelectThread = vi.fn();
    const onCreateThread = vi.fn();
    render(
      <TabStrip
        threads={[running, idle]}
        selectedThreadId={running.id}
        busy
        onSelectThread={onSelectThread}
        onCreateThread={onCreateThread}
      />,
    );

    const strip = screen.getByRole("tablist", { name: "Open Sessions" });
    expect(strip.getAttribute("aria-busy")).toBe("true");
    for (const tab of screen.getAllByRole("tab")) {
      expect((tab as HTMLButtonElement).disabled).toBe(true);
    }
    const newTab = screen.getByRole("button", {
      name: "New tab",
    }) as HTMLButtonElement;
    expect(newTab.disabled).toBe(true);

    fireEvent.click(tabByTitle("Idle session"));
    fireEvent.click(newTab);
    expect(onSelectThread).not.toHaveBeenCalled();
    expect(onCreateThread).not.toHaveBeenCalled();
  });

  it("renders nothing when the project has no Sessions", () => {
    const { container } = render(
      <TabStrip
        threads={[archived]}
        selectedThreadId={null}
        busy={false}
        onSelectThread={vi.fn()}
      />,
    );
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(container.textContent).toBe("");
  });
});

describe("PaneControls", () => {
  it("collapses the sidebar and expands the thread pane as toggles", () => {
    const onToggleSidebar = vi.fn();
    const onToggleThreadExpanded = vi.fn();
    const { rerender } = render(
      <PaneControls
        sidebarCollapsed={false}
        threadExpanded={false}
        onToggleSidebar={onToggleSidebar}
        onToggleThreadExpanded={onToggleThreadExpanded}
      />,
    );

    const collapse = screen.getByRole("button", {
      name: "Collapse navigation pane",
    });
    const expand = screen.getByRole("button", { name: "Expand thread pane" });
    expect(collapse.getAttribute("aria-pressed")).toBe("false");
    expect(expand.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(collapse);
    fireEvent.click(expand);
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
    expect(onToggleThreadExpanded).toHaveBeenCalledTimes(1);

    rerender(
      <PaneControls
        sidebarCollapsed
        threadExpanded
        onToggleSidebar={onToggleSidebar}
        onToggleThreadExpanded={onToggleThreadExpanded}
      />,
    );
    expect(
      screen
        .getByRole("button", { name: "Expand navigation pane" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Restore thread pane" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("hides the sidebar toggle where the drawer replaces the pane", () => {
    render(
      <PaneControls
        sidebarCollapsed={false}
        threadExpanded={false}
        onToggleSidebar={vi.fn()}
        onToggleThreadExpanded={vi.fn()}
        canToggleSidebar={false}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /navigation pane/ }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Expand thread pane" }),
    ).toBeTruthy();
  });

  it("exposes the real global sidebar binding via aria-keyshortcuts", () => {
    render(
      <PaneControls
        sidebarCollapsed={false}
        threadExpanded={false}
        onToggleSidebar={vi.fn()}
        onToggleThreadExpanded={vi.fn()}
      />,
    );

    expect(
      screen
        .getByRole("button", { name: "Collapse navigation pane" })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("Control+B");
    // The thread-pane toggle is not a keybinding command, so it invents none.
    expect(
      screen
        .getByRole("button", { name: "Expand thread pane" })
        .getAttribute("aria-keyshortcuts"),
    ).toBeNull();
  });

  it("reflects a remapped sidebar chord in aria-keyshortcuts", () => {
    expect(setKeybinding("view.toggle-sidebar", "Mod+Alt+B")).toMatchObject({
      ok: true,
    });
    render(
      <PaneControls
        sidebarCollapsed={false}
        threadExpanded={false}
        onToggleSidebar={vi.fn()}
        onToggleThreadExpanded={vi.fn()}
      />,
    );

    expect(
      screen
        .getByRole("button", { name: "Collapse navigation pane" })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("Control+Alt+B");
  });

  it("drives the shell state: toggles flip, leaving threads resets both", async () => {
    const { result } = renderHook(() => useDesktopUi());
    act(() => result.current.toggleSidebar());
    act(() => result.current.toggleThreadExpanded());
    expect(result.current.sidebarCollapsed).toBe(true);
    expect(result.current.threadExpanded).toBe(true);

    await act(async () => {
      expect(await result.current.navigateTo("skills")).toBe(true);
    });
    expect(result.current.sidebarCollapsed).toBe(false);
    expect(result.current.threadExpanded).toBe(false);
  });
});

describe("StatusBar", () => {
  it("names the host, the checkout and the live Turns", () => {
    const thread = makeThread({
      id: "thread-1",
      title: "Session",
      status: "running",
      worktreePath: "/home/salik/worktrees/wt-1",
    });
    const { container } = render(
      <StatusBar
        runtime={readyRuntime}
        hostKind="desktop"
        project={project}
        thread={thread}
        activeTurns={2}
        queuedTurns={1}
      />,
    );

    const bar = screen.getByRole("contentinfo", { name: "Host and checkout" });
    expect(bar.getAttribute("aria-busy")).toBe("true");
    expect(bar.textContent).toContain("Desktop host");
    expect(bar.textContent).toContain("Ready");
    expect(bar.querySelector('[data-phase="ready"]')).not.toBeNull();
    expect(bar.textContent).toContain("Repo · repo");
    expect(bar.textContent).toContain("Worktree wt-1");
    expect(bar.textContent).toContain("Trusted");
    expect(bar.textContent).toContain("2 active");
    expect(bar.textContent).toContain("1 queued");
    expect(container.querySelector("footer")).toBe(bar);
  });

  it("says which host and how far the service got when nothing is open", () => {
    render(
      <StatusBar
        runtime={{ ...readyRuntime, phase: "crashed" }}
        hostKind="browser"
        project={null}
        thread={null}
        activeTurns={0}
        queuedTurns={0}
      />,
    );

    const bar = screen.getByRole("contentinfo", { name: "Host and checkout" });
    expect(bar.getAttribute("aria-busy")).toBe("false");
    expect(bar.textContent).toContain("Browser host");
    expect(bar.textContent).toContain("Stopped unexpectedly");
    expect(bar.textContent).toContain("No checkout open");
    expect(bar.querySelector('[data-phase="crashed"]')).not.toBeNull();
  });

  it.each(["starting", "stopping"] as const)(
    "marks the %s runtime phase busy",
    (phase) => {
      render(
        <StatusBar
          runtime={{ ...readyRuntime, phase }}
          hostKind="desktop"
          project={null}
          thread={null}
          activeTurns={0}
          queuedTurns={0}
        />,
      );

      const bar = screen.getByRole("contentinfo", {
        name: "Host and checkout",
      });
      expect(bar.getAttribute("aria-busy")).toBe("true");
      expect(bar.querySelector(`[data-phase="${phase}"]`)).not.toBeNull();
    },
  );

  it("never claims trust for a recovered-history checkout", () => {
    render(
      <StatusBar
        runtime={readyRuntime}
        hostKind="desktop"
        project={{
          ...project,
          canonicalPath:
            "/tmp/.deepcode/sessions/.missing-workspaces/session-1",
        }}
        thread={null}
        activeTurns={0}
        queuedTurns={0}
      />,
    );
    const bar = screen.getByRole("contentinfo", { name: "Host and checkout" });
    expect(bar.textContent).toContain("Folder unavailable");
    expect(bar.textContent).not.toContain("Trusted");
    expect(bar.textContent).not.toContain("Not trusted");
  });

  it("flags an untrusted checkout instead of claiming trust", () => {
    render(
      <StatusBar
        runtime={readyRuntime}
        hostKind={undefined}
        project={{ ...project, trustState: "untrusted" }}
        thread={null}
        activeTurns={0}
        queuedTurns={0}
      />,
    );
    const bar = screen.getByRole("contentinfo", { name: "Host and checkout" });
    expect(bar.textContent).toContain("Local host");
    expect(bar.textContent).toContain("Not trusted");
  });
});

describe("TabStrip keyboard", () => {
  it("moves between tabs with Arrow/Home/End and keeps a single tab stop", () => {
    const onSelect = vi.fn();
    render(
      <TabStrip
        threads={[idle, failed, waiting, running, archived]}
        selectedThreadId={running.id}
        busy={false}
        onSelectThread={onSelect}
      />,
    );
    const tabs = screen.getAllByRole("tab") as HTMLButtonElement[];
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);

    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith(waiting.id);
    expect(document.activeElement).toBe(tabs[1]);

    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(onSelect).toHaveBeenLastCalledWith(idle.id);
    expect(document.activeElement).toBe(tabs[3]);

    fireEvent.keyDown(tabs[3]!, { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith(running.id);
    expect(document.activeElement).toBe(tabs[0]);

    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    expect(onSelect).toHaveBeenLastCalledWith(idle.id);
    expect(document.activeElement).toBe(tabs[3]);

    fireEvent.keyDown(tabs[3]!, { key: "Home" });
    expect(onSelect).toHaveBeenLastCalledWith(running.id);
    expect(document.activeElement).toBe(tabs[0]);

    // Non-tablist keys leave the selection alone.
    onSelect.mockClear();
    fireEvent.keyDown(tabs[0]!, { key: "a" });
    expect(onSelect).not.toHaveBeenCalled();
  });
});
