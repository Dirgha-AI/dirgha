/**
 * Sidebar keyboard ownership: Ctrl/Cmd+K belongs to the shell dispatcher
 * (`useCommandKeybindings`), not the sidebar, so the palette always opens
 * deterministically. The sidebar keeps its own New Session chord and its
 * Sessions-search Escape handling.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initI18n, __setLocaleForTests } from "../../app/i18n";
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
    destination?: "threads" | "evidence" | "marketplace";
    marketplaceRoute?: { section: "hub" | "jobs" | "wallet" | "receipts" | "disputes" | "reputation" };
    settingsOpen?: boolean;
    onDestination?: (destination: "threads" | "evidence" | "marketplace") => void;
    onMarketplaceSection?: (section: "hub" | "jobs" | "wallet" | "receipts" | "disputes" | "reputation") => void;
    onOpenSettings?: () => void;
    includePalette?: boolean;
  } = {},
) {
  const palette = options.palette ?? vi.fn();
  const onQueryChange = options.onQueryChange ?? vi.fn();
  const onCreateThread = options.onCreateThread ?? vi.fn();
  const onRevealDrawer = options.onRevealDrawer ?? vi.fn();
  const onDestination = options.onDestination ?? vi.fn();
  const onMarketplaceSection = options.onMarketplaceSection ?? vi.fn();
  const onOpenSettings = options.onOpenSettings ?? vi.fn();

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
        destination={options.destination ?? "threads"}
        marketplaceRoute={options.marketplaceRoute}
        settingsOpen={options.settingsOpen ?? false}
        drawer={options.drawer}
        inert={false}
        onRevealDrawer={onRevealDrawer}
        onOpenCommandPalette={options.includePalette === false ? undefined : palette}
        onDestination={onDestination}
        onMarketplaceSection={onMarketplaceSection}
        onOpenSettings={onOpenSettings}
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
  return {
    palette,
    onQueryChange,
    onCreateThread,
    onRevealDrawer,
    onDestination,
    onMarketplaceSection,
    onOpenSettings,
  };
}

beforeEach(async () => {
  window.localStorage.clear();
  await __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("DesktopSidebar keyboard routing", () => {
  it("groups every destination without losing labels, routes, or shortcut hints", () => {
    const { onDestination, onOpenSettings } = renderSidebar({ destination: "evidence" });
    const navigation = screen.getByRole("navigation", { name: "Dirgha destinations" });
    expect(within(navigation).getAllByRole("button")).toHaveLength(17);
    for (const label of ["Work", "Build", "Knowledge", "Workspace"]) {
      expect(within(navigation).getByRole("region", { name: label })).toBeTruthy();
    }

    const evidence = within(
      within(navigation).getByRole("region", { name: "Knowledge" }),
    ).getByRole("button", { name: "Evidence" });
    expect(evidence.getAttribute("aria-current")).toBe("page");
    fireEvent.click(evidence);
    expect(onDestination).toHaveBeenCalledWith("evidence");

    // Command palette and Settings are pinned below the scrolling
    // destinations, not inside them, so neither is pushed below the fold.
    expect(within(navigation).queryByRole("button", { name: /Command palette/ })).toBeNull();
    expect(within(navigation).queryByRole("button", { name: "Settings" })).toBeNull();
    const palette = screen.getByRole("button", { name: /Command palette/ });
    expect(palette.getAttribute("data-destination")).toBe("command-palette");
    expect(palette.textContent).toContain(`${modKey()}K`);
    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings.getAttribute("data-destination")).toBe("settings");
    fireEvent.click(settings);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Command palette/ }).textContent)
      .toContain(`${modKey()}K`);
  });

  it("keeps one top-level Marketplace entry and shows its sub-items only when open", () => {
    const { onDestination, onMarketplaceSection } = renderSidebar({ destination: "evidence" });
    const navigation = screen.getByRole("navigation", { name: "Dirgha destinations" });
    const marketplace = within(navigation).getByRole("button", { name: "Marketplace" });
    expect(marketplace.getAttribute("data-destination")).toBe("marketplace");
    expect(marketplace.getAttribute("aria-expanded")).toBe("false");
    expect(within(navigation).queryByRole("button", { name: "Jobs/Orders" })).toBeNull();
    fireEvent.click(marketplace);
    expect(onDestination).toHaveBeenCalledWith("marketplace");

    cleanup();
    const open = renderSidebar({
      destination: "marketplace",
      marketplaceRoute: { section: "wallet" },
    });
    const openNav = screen.getByRole("navigation", { name: "Dirgha destinations" });
    const group = within(openNav).getByRole("group", { name: "Marketplace sections" });
    expect(within(group).getAllByRole("button")).toHaveLength(5);
    expect([...within(group).getAllByRole("button")].map((button) => button.textContent)).toEqual([
      "Jobs/Orders",
      "Wallet",
      "Receipts",
      "Disputes",
      "Reputation",
    ]);
    const wallet = within(group).getByRole("button", { name: "Wallet" });
    expect(wallet.getAttribute("aria-current")).toBe("page");
    expect(
      within(openNav).getByRole("button", { name: "Marketplace" }).getAttribute("aria-expanded"),
    ).toBe("true");
    fireEvent.click(within(group).getByRole("button", { name: "Disputes" }));
    expect(open.onMarketplaceSection).toHaveBeenCalledWith("disputes");
  });

  it("reveals a deep-linked current destination without stealing focus", () => {
    const reveal = vi.fn();
    Element.prototype.scrollIntoView = reveal;
    renderSidebar({ destination: "evidence" });
    expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
    expect(document.activeElement).toBe(document.body);
  });

  it("reveals more destinations without truncating the scrollport or stealing focus", () => {
    renderSidebar();
    const navigation = screen.getByRole("navigation", { name: "Dirgha destinations" });
    const scrollBy = vi.fn();
    Object.defineProperties(navigation, {
      clientHeight: { configurable: true, value: 240 },
      scrollHeight: { configurable: true, value: 700 },
      scrollBy: { configurable: true, value: scrollBy },
    });
    const more = screen.getByRole("button", { name: "More destinations" });
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(more);
    expect(scrollBy).toHaveBeenCalledWith({ top: 208 });
    more.focus();
    Object.defineProperty(navigation, "scrollTop", { configurable: true, value: 220 });
    fireEvent.scroll(navigation);
    expect(navigation.getAttribute("data-at-end")).toBe("false");
    expect(document.activeElement).toBe(more);
    fireEvent.click(more);
    Object.defineProperty(navigation, "scrollTop", { configurable: true, value: 460 });
    fireEvent.scroll(navigation);
    const finalDestination = screen.getByRole("button", { name: /^Enterprise$/ });
    expect(document.activeElement).toBe(finalDestination);
    expect(screen.queryByRole("button", { name: "More destinations" })).toBeNull();
    expect(navigation.getAttribute("data-at-end")).toBe("true");
  });

  it("omits the command action when its owner is absent", () => {
    renderSidebar({ includePalette: false });
    expect(screen.queryByRole("button", { name: /Command palette/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
  });

  it("localizes the new navigation groups in zh-CN", async () => {
    await __setLocaleForTests("zh-CN");
    renderSidebar();
    const navigation = screen.getByRole("navigation", { name: "Dirgha 导航" });
    for (const label of ["工作", "开发", "知识", "工作区"]) {
      expect(within(navigation).getByRole("region", { name: label })).toBeTruthy();
    }
  });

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

describe("DesktopSidebar shape", () => {
  it("keeps New Session and the session search on every destination", () => {
    renderSidebar({ destination: "evidence" });
    expect(screen.getByRole("button", { name: /New Session/ })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Search Sessions" })).toBeTruthy();
  });
});
