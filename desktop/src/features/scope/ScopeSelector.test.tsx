/**
 * Scope selector checks.
 *
 * jsdom has no layout engine, so the width checks prove the responsive
 * decision (data-layout at the 720px breakpoint) and that no level is
 * width-gated away — not pixels. Everything else is behaviour: offline and
 * unconfigured honesty, per-workspace persistence across remounts, and the
 * keyboard path from the trigger through the levels and back.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import type { Project } from "../../generated/app-server";
import { ScopeSelector } from "./ScopeSelector";
import { ScopeError, type ScopeClient } from "./scopeClient";
import type { ScopeSnapshot } from "./scopeContract";
import { memoryScopeStorage, saveScopeFor, savedScopeFor } from "./scopeSettings";
import { memoryWorkspaceStore } from "./scopeWorkspaceStore";

initI18n();

const WIDTHS = [320, 768, 1440] as const;

const SNAPSHOT: ScopeSnapshot = {
  organization: {
    id: "account:usr_1",
    name: "Ada",
    detail: "ada@example.com",
  },
  workspaces: [
    { id: "wsp_1", name: "Alpha", slug: "alpha" },
    { id: "wsp_2", name: "Beta", slug: "beta" },
  ],
};

function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      return {
        matches: max ? width <= Number(max[1]) : false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

function project(id: string, displayName: string): Project {
  return {
    id,
    canonicalPath: `/work/${displayName.toLowerCase()}`,
    displayName,
    trustState: "trusted",
    settings: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastOpenedAt: "2026-01-01T00:00:00.000Z",
  };
}

const PROJECTS = [project("prj_alpha", "Alpha project"), project("prj_beta", "Beta project")];

function readyClient(snapshot: ScopeSnapshot = SNAPSHOT): ScopeClient {
  return { load: vi.fn().mockResolvedValue(snapshot) };
}

function failingClient(phase: "unconfigured" | "offline" | "unauthorized" | "error", message: string): ScopeClient {
  return {
    load: vi.fn().mockRejectedValue(new ScopeError(phase, message)),
  };
}

function renderSelector(overrides: {
  client?: ScopeClient;
  storage?: ReturnType<typeof memoryScopeStorage> | null;
  workspaceStore?: ReturnType<typeof memoryWorkspaceStore>;
  selectedProjectId?: string | null;
  onSelectProject?: (projectId: string) => void;
} = {}) {
  const onSelectProject = overrides.onSelectProject ?? vi.fn();
  const workspaceStore = overrides.workspaceStore ?? memoryWorkspaceStore("wsp_1");
  const storage = overrides.storage === undefined ? memoryScopeStorage() : overrides.storage;
  const client = overrides.client ?? readyClient();
  const view = render(
    <ScopeSelector
      projects={PROJECTS}
      selectedProjectId={overrides.selectedProjectId ?? "prj_alpha"}
      onSelectProject={onSelectProject}
      client={client}
      storage={storage}
      workspaceStore={workspaceStore}
    />,
  );
  return { ...view, onSelectProject, workspaceStore, storage, client };
}

async function waitForPhase(container: HTMLElement, phase: string): Promise<void> {
  await waitFor(() => {
    expect(container.querySelector(`[data-phase="${phase}"]`)).not.toBeNull();
  });
}

function trigger(): HTMLElement {
  return screen.getByRole("button", { name: /^Scope:/ });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ScopeSelector width matrix", () => {
  for (const width of WIDTHS) {
    it(`keeps every level reachable at ${width}px`, async () => {
      installViewport(width);
      const { container } = renderSelector();
      await waitForPhase(container, "ready");

      expect(trigger()).toBeTruthy();
      fireEvent.click(trigger());

      const dialog = screen.getByRole("dialog", { name: "Choose scope" });
      expect(dialog.getAttribute("data-layout")).toBe(width <= 720 ? "compact" : "wide");
      expect(screen.getByRole("listbox", { name: "Organization" })).toBeTruthy();
      expect(screen.getByRole("listbox", { name: "Project" })).toBeTruthy();
      expect(screen.getByRole("listbox", { name: "Workspace" })).toBeTruthy();
      expect(screen.getByRole("option", { name: /Beta project/ })).toBeTruthy();
      expect(
        within(screen.getByRole("listbox", { name: "Workspace" })).getByRole(
          "option",
          { name: /Beta/i },
        ),
      ).toBeTruthy();

      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(trigger().getAttribute("aria-expanded")).toBe("false");
    });
  }
});

describe("ScopeSelector state honesty", () => {
  it("says no control plane is configured and still switches the local project", async () => {
    const { container, onSelectProject } = renderSelector({
      client: failingClient("unconfigured", "No control plane connection is configured."),
    });
    await waitForPhase(container, "unconfigured");

    fireEvent.click(trigger());
    expect(
      screen.getByText("No control plane connection", { selector: "strong" }),
    ).toBeTruthy();
    expect(
      screen.getByText(/Projects still switch locally/),
    ).toBeTruthy();
    expect(
      screen.getByText("Connect a control plane to choose one."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    fireEvent.click(screen.getByRole("option", { name: /Beta project/ }));
    expect(onSelectProject).toHaveBeenCalledWith("prj_beta");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("reports an unreachable control plane, names the reason and retries", async () => {
    const client = failingClient("offline", "127.0.0.1:4100 did not answer.");
    const { container } = renderSelector({ client });
    await waitForPhase(container, "offline");

    fireEvent.click(trigger());
    expect(screen.getByText("Control plane unreachable")).toBeTruthy();
    expect(screen.getByText("127.0.0.1:4100 did not answer.")).toBeTruthy();
    expect(
      screen.getByText("Workspaces are unavailable while offline."),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("listbox", { name: "Workspace" })).queryAllByRole("option"),
    ).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(client.load).toHaveBeenCalledTimes(2));
  });

  it("separates a refused credential from an offline control plane", async () => {
    const { container } = renderSelector({
      client: failingClient("unauthorized", "Token rejected"),
    });
    await waitForPhase(container, "unauthorized");

    fireEvent.click(trigger());
    expect(screen.getByText("Connection refused")).toBeTruthy();
    expect(screen.getByText(/Check the token/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("shows a named empty state when the account can see no workspace", async () => {
    const { container } = renderSelector({
      client: readyClient({ ...SNAPSHOT, workspaces: [] }),
    });
    await waitForPhase(container, "ready");

    fireEvent.click(trigger());
    expect(screen.getByText("No workspaces yet")).toBeTruthy();
    expect(
      screen.getByText("This account can't see a workspace."),
    ).toBeTruthy();
  });
});

describe("ScopeSelector persistence", () => {
  it("remembers the project per workspace and restores it on remount", async () => {
    const storage = memoryScopeStorage();
    const workspaceStore = memoryWorkspaceStore("wsp_1");
    const first = renderSelector({ storage, workspaceStore });

    await waitForPhase(first.container, "ready");
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("option", { name: /Beta project/ }));
    expect(first.onSelectProject).toHaveBeenCalledWith("prj_beta");
    expect(savedScopeFor("wsp_1", storage)).toEqual({
      organizationId: "account:usr_1",
      projectId: "prj_beta",
    });

    first.unmount();
    const onSelectProject = vi.fn();
    const second = renderSelector({ storage, workspaceStore, onSelectProject });

    await waitFor(() => expect(onSelectProject).toHaveBeenCalledWith("prj_beta"));
    expect(second.workspaceStore.read()).toBe("wsp_1");
  });

  it("keeps one project per workspace when switching between them", async () => {
    const storage = memoryScopeStorage();
    const workspaceStore = memoryWorkspaceStore("wsp_1");
    const { container, onSelectProject } = renderSelector({ storage, workspaceStore });
    await waitForPhase(container, "ready");

    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("option", { name: /Beta project/ }));
    expect(savedScopeFor("wsp_1", storage)?.projectId).toBe("prj_beta");

    fireEvent.click(trigger());
    fireEvent.click(
      within(screen.getByRole("listbox", { name: "Workspace" })).getByRole(
        "option",
        { name: /Beta/i },
      ),
    );
    expect(workspaceStore.read()).toBe("wsp_2");
    expect(savedScopeFor("wsp_2", storage)?.projectId).toBe("prj_beta");

    fireEvent.click(trigger());
    fireEvent.click(
      within(screen.getByRole("listbox", { name: "Workspace" })).getByRole(
        "option",
        { name: /Alpha/i },
      ),
    );
    expect(workspaceStore.read()).toBe("wsp_1");
    await waitFor(() =>
      expect(onSelectProject).toHaveBeenLastCalledWith("prj_beta"),
    );
  });

  it("ignores a remembered project the shell no longer lists", async () => {
    const storage = memoryScopeStorage();
    const workspaceStore = memoryWorkspaceStore("wsp_1");
    saveScopeFor(
      "wsp_1",
      { organizationId: "account:usr_1", projectId: "prj_gone", workspaceId: "wsp_1" },
      storage,
    );
    const onSelectProject = vi.fn();
    const { container } = renderSelector({ storage, workspaceStore, onSelectProject });
    await waitForPhase(container, "ready");
    expect(onSelectProject).not.toHaveBeenCalledWith("prj_gone");
  });
});

describe("ScopeSelector keyboard", () => {
  it("moves within a level, chooses with Enter and returns focus", async () => {
    const { container, onSelectProject } = renderSelector();
    await waitForPhase(container, "ready");

    fireEvent.click(trigger());
    const alpha = screen.getByRole("option", { name: /Alpha project/ });
    await waitFor(() => expect(document.activeElement).toBe(alpha));

    fireEvent.keyDown(alpha, { key: "ArrowDown" });
    const beta = screen.getByRole("option", { name: /Beta project/ });
    await waitFor(() => expect(document.activeElement).toBe(beta));

    fireEvent.keyDown(beta, { key: "Enter" });
    expect(onSelectProject).toHaveBeenCalledWith("prj_beta");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("moves between levels with Left and Right and jumps with Home/End", async () => {
    const { container } = renderSelector();
    await waitForPhase(container, "ready");

    fireEvent.click(trigger());
    const alphaProject = screen.getByRole("option", { name: /Alpha project/ });
    await waitFor(() => expect(document.activeElement).toBe(alphaProject));
    fireEvent.keyDown(alphaProject, { key: "ArrowRight" });
    const workspace = within(
      screen.getByRole("listbox", { name: "Workspace" }),
    ).getByRole("option", { name: /Alpha/i });
    await waitFor(() => expect(document.activeElement).toBe(workspace));

    fireEvent.keyDown(workspace, { key: "End" });
    const betaWorkspace = within(
      screen.getByRole("listbox", { name: "Workspace" }),
    ).getByRole("option", { name: /Beta/i });
    await waitFor(() => expect(document.activeElement).toBe(betaWorkspace));

    fireEvent.keyDown(betaWorkspace, { key: "Home" });
    await waitFor(() => expect(document.activeElement).toBe(workspace));

    fireEvent.keyDown(workspace, { key: "ArrowLeft" });
    const projectAgain = screen.getByRole("option", { name: /Alpha project/ });
    await waitFor(() => expect(document.activeElement).toBe(projectAgain));

    fireEvent.keyDown(projectAgain, { key: "ArrowLeft" });
    const organization = screen.getByRole("option", { name: /Ada/ });
    await waitFor(() => expect(document.activeElement).toBe(organization));
  });

  it("closes on Escape and puts focus back on the trigger", async () => {
    const { container } = renderSelector();
    await waitForPhase(container, "ready");

    fireEvent.click(trigger());
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});
