/**
 * T-238 — Settings IA: Agent / Review / Organization groups, every
 * section navigable, the context meter on Instructions, the usage table
 * in Organization > Usage, and the five Organization sections that read the
 * control plane and say plainly when no connection is configured.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  Project,
  SettingsSnapshot,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { SettingsDialog } from "./SettingsDialog";
import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  normalizeSettingsSectionId,
  SETTINGS_SECTION_META,
  settingsSectionsForGroup,
  type SettingsSectionId,
} from "./settingsSections";
import { SETTINGS_SEARCH_ENTRIES } from "./settingsSearch";
import { contextMeterData } from "./sections/ContextMeterCard";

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
    {
      id: "small-model",
      contextWindow: 32000,
      maxOutputTokens: 4096,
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

function fakeRuntime(
  overrides: Record<string, unknown> = {},
): ClientRuntime {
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
    // Git & PRs reads through the same app-server contract as the
    // Inspector's git tab; these are the shapes its client unwraps.
    "git/status": {
      status: {
        repositoryRoot: "/workspace/demo-repo",
        branch: "main",
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        detached: false,
        entries: [],
      },
    },
    "git/branch/list": {
      branches: [{ name: "main", current: true, remote: false }],
    },
    "git/pull-request/list": {
      available: true,
      source: "api",
      reason: null,
      pullRequests: [],
    },
    ...overrides,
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

async function renderDialog(
  initialSection?: SettingsSectionId,
  onClose: () => void = vi.fn(),
  dialogName = "Settings",
) {
  render(
    <SettingsDialog
      runtime={fakeRuntime()}
      project={project}
      settings={settings}
      busy={false}
      onRefresh={vi.fn(async () => {})}
      onUpdate={vi.fn(async () => true)}
      onClose={onClose}
      initialSection={initialSection}
    />,
  );
  return screen.findByRole("dialog", { name: dialogName }, { timeout: 5_000 });
}

function nav(dialog: HTMLElement) {
  return within(dialog).getByRole("navigation", { name: "Settings sections" });
}

/** The content column, for queries that must ignore the rail. */
function settingsContent(dialog: HTMLElement): HTMLElement {
  const content = dialog.querySelector<HTMLElement>("[data-settings-content]");
  if (!content) throw new Error("settings content column not found");
  return content;
}

function projectFile(relative: string): string {
  for (const candidate of [relative, `desktop/${relative}`]) {
    const full = resolve(process.cwd(), candidate);
    if (existsSync(full)) return readFileSync(full, "utf8");
  }
  throw new Error(`file not found: ${relative}`);
}

beforeAll(() => {
  initI18n();
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

beforeEach(async () => {
  await __setLocaleForTests("en");
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${window.location.search}`,
  );
});

afterEach(cleanup);

describe("settings section registry (T-238 IA)", () => {
  it("localizes the rendered Settings groups in zh-CN", async () => {
    await __setLocaleForTests("zh-CN");
    const dialog = await renderDialog(undefined, vi.fn(), "设置");
    for (const label of ["运行", "训练与服务", "治理"]) {
      expect(within(dialog).getByText(label, { selector: "p" })).toBeTruthy();
    }
  });

  it("puts Models & providers first under Agent, not Review", () => {
    const meta = SETTINGS_SECTION_META.find(
      (section) => section.id === "agent-config",
    );
    expect(meta?.group).toBe("agent");
    expect(meta?.label).toBe("Models & providers");
    expect(settingsSectionsForGroup("agent")[0]?.id).toBe("agent-config");
  });

  it("groups sections exactly as Run / Train & serve / Govern", () => {
    expect(SETTINGS_GROUPS.map((group) => group.label)).toEqual([
      "Run",
      "Train & serve",
      "Govern",
    ]);
    expect(
      settingsSectionsForGroup("agent").map((section) => section.label),
    ).toEqual([
      "Models & providers",
      "Instructions",
      "Skills",
      "Plugins",
      "Sessions",
      "Git & PRs",
    ]);
    expect(
      settingsSectionsForGroup("review").map((section) => section.label),
    ).toEqual(["Repositories"]);
    expect(
      settingsSectionsForGroup("organization").map(
        (section) => section.label,
      ),
    ).toEqual([
      "General",
      "Notifications",
      "Keyboard shortcuts",
      "Identity & access",
      "Policy",
      "Members",
      "Billing",
      "Usage",
      "Activity",
      "Audit log",
    ]);
  });

  it("backs every Organization section with a real read", () => {
    expect(
      SETTINGS_SECTIONS.filter(
        (section) => section.availability === "unavailable",
      ),
    ).toEqual([]);
    expect(
      SETTINGS_SECTIONS.filter(
        (section) => section.group === "organization",
      ).map((section) => section.id),
    ).toEqual([
      "general",
      "notifications",
      "keybindings",
      "identity-access",
      "policy",
      "members",
      "billing",
      "usage",
      "activity",
      "audit-log",
    ]);
  });

  it("keeps pre-T-238 section ids working as aliases", () => {
    expect(normalizeSettingsSectionId("models")).toBe("agent-config");
    expect(normalizeSettingsSectionId("agent-presets")).toBe("instructions");
    expect(normalizeSettingsSectionId("usage")).toBe("usage");
    expect(normalizeSettingsSectionId(undefined)).toBe("general");
    expect(normalizeSettingsSectionId("no-such-section")).toBe("general");
  });

  it("describes the backed Identity & access page honestly in search", () => {
    // The section reads a real panel (control-plane client, or its own
    // "not configured" state), so the search row must not call it missing.
    const section = SETTINGS_SECTIONS.find(
      (candidate) => candidate.id === "identity-access",
    );
    expect(section?.availability).toBe("available");
    const entry = SETTINGS_SEARCH_ENTRIES.find(
      (candidate) => candidate.id === "section.identity-access",
    );
    expect(entry).toBeTruthy();
    expect(entry?.description).not.toMatch(/not available|not connected/i);
    expect(entry?.description).toMatch(/control-plane/);
  });

  it("describes every backed Organization page honestly in search", () => {
    for (const id of [
      "policy",
      "members",
      "billing",
      "activity",
      "audit-log",
    ] as const) {
      const entry = SETTINGS_SEARCH_ENTRIES.find(
        (candidate) => candidate.id === `section.${id}`,
      );
      expect(entry).toBeTruthy();
      // A backed read, never a "missing" claim and never a dead page.
      expect(entry?.description).not.toMatch(
        /not available|not configured in settings|not managed/i,
      );
      expect(entry?.description).toMatch(/control plane/);
    }
  });
});

describe("context meter data", () => {
  it("derives the configured model's share of its context window", () => {
    expect(contextMeterData(settings)).toEqual({
      modelId: "test-model",
      contextWindow: 200000,
      maxOutputTokens: 8192,
      percent: 4.1,
    });
  });

  it("reports unknowns honestly instead of inventing numbers", () => {
    expect(contextMeterData(null)).toEqual({
      modelId: null,
      contextWindow: null,
      maxOutputTokens: null,
      percent: null,
    });
    expect(
      contextMeterData({
        ...settings,
        agents: { defaults: { model: "missing-model", maxTokens: 1000 } },
        models: [],
      }),
    ).toEqual({
      modelId: "missing-model",
      contextWindow: null,
      maxOutputTokens: 1000,
      percent: null,
    });
  });
});

describe("Settings dialog navigation", () => {
  it("renders the three groups and every section in the rail", async () => {
    const dialog = await renderDialog();
    const rail = nav(dialog);
    for (const group of ["Run", "Train & serve", "Govern"]) {
      expect(within(rail).getByText(group)).toBeTruthy();
    }
    expect(
      within(rail)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(
      SETTINGS_SECTIONS.map((section) => section.label),
    );
  });

  it("backs every section and leaves no rail button tagged unavailable", async () => {
    const dialog = await renderDialog();
    const rail = nav(dialog);
    for (const section of SETTINGS_SECTIONS) {
      expect(section.availability).toBe("available");
      // Exact name match: no pill can contribute to the accessible name.
      const button = within(rail).getByRole("button", { name: section.label });
      expect(button.querySelector("[data-settings-unavailable-tag]")).toBeNull();
    }
  });

  it("lands on General by default and navigates to real pages", async () => {
    const dialog = await renderDialog();
    const rail = nav(dialog);
    // Default landing is General (PermissionCard), as before T-238.
    expect(
      within(rail)
        .getByRole("button", { name: "General" })
        .getAttribute("data-active"),
    ).toBe("true");
    expect(
      within(dialog).getByRole("combobox", { name: "Default Session access" }),
    ).toBeTruthy();
    // General carries the Savvy opt-in card, off by default.
    expect(
      within(dialog).getByRole("heading", { name: "Dirgha Computer Use (Savvy)" }),
    ).toBeTruthy();
    expect(
      within(dialog).getByLabelText(
        "Enable Dirgha Computer Use (experimental)",
      ),
    ).toHaveProperty("checked", false);

    // Agent > Instructions carries the context meter.
    fireEvent.click(within(rail).getByRole("button", { name: "Instructions" }));
    expect(
      await within(dialog).findByRole("heading", { name: "Context meter" }),
    ).toBeTruthy();
    const meter = within(dialog).getByRole("meter", { name: "Context meter" });
    expect(meter.getAttribute("aria-valuenow")).toBe("4.1");
    expect(within(dialog).getByText(/8,192 \/ 200,000 tokens/)).toBeTruthy();
    expect(
      await within(dialog).findByRole("heading", { name: "Agent presets" }),
    ).toBeTruthy();

    // Agent > Skills and Agent > Plugins embed their real pages.
    fireEvent.click(within(rail).getByRole("button", { name: "Skills" }));
    expect(
      await within(dialog).findByRole("heading", { name: "Skills" }),
    ).toBeTruthy();
    fireEvent.click(within(rail).getByRole("button", { name: "Plugins" }));
    expect(
      await within(dialog).findByRole("heading", { name: "Plugins" }),
    ).toBeTruthy();

    // Agent > Sessions carries the new-Session defaults.
    fireEvent.click(within(rail).getByRole("button", { name: "Sessions" }));
    expect(
      await within(dialog).findByRole("combobox", {
        name: "Default for new Sessions",
      }),
    ).toBeTruthy();

    // Review > Repositories shows the connected project, read-only.
    fireEvent.click(
      within(rail).getByRole("button", { name: "Repositories" }),
    );
    expect(
      await within(dialog).findByRole("heading", { name: "Repositories" }),
    ).toBeTruthy();
    expect(within(dialog).getByText("Demo repo")).toBeTruthy();
    expect(within(dialog).getByText("/workspace/demo-repo")).toBeTruthy();

    // Agent > Models & providers is the existing Models page under its new name.
    fireEvent.click(
      within(rail).getByRole("button", { name: "Models & providers" }),
    );
    expect(
      await within(dialog).findByRole("heading", { name: "AI providers" }),
    ).toBeTruthy();
  });

  it("opens directly on a targeted section", async () => {
    const dialog = await renderDialog("usage");
    expect(
      within(nav(dialog))
        .getByRole("button", { name: "Usage" })
        .getAttribute("data-active"),
    ).toBe("true");
    expect(await within(dialog).findByRole("table")).toBeTruthy();
  });

  it("renders the real Git panel when a Session is active", async () => {
    const runtime = fakeRuntime();
    render(
      <SettingsDialog
        runtime={runtime}
        project={project}
        settings={settings}
        busy={false}
        onRefresh={vi.fn(async () => {})}
        onUpdate={vi.fn(async () => true)}
        onClose={vi.fn()}
        initialSection="git-prs"
        threadId="thread-1"
      />,
    );
    const dialog = await screen.findByRole(
      "dialog",
      { name: "Settings" },
      { timeout: 5_000 },
    );
    const statusLine = await within(dialog).findByTestId("git-status-line");
    expect(statusLine.textContent).toContain("main");
    expect(statusLine.textContent).toContain("clean worktree");
    // The panel is bound to the active Session, not to an arbitrary thread.
    expect(runtime.request).toHaveBeenCalledWith("git/status", {
      threadId: "thread-1",
    });
  });

  it("says plainly that a Session workspace has no GitHub remote", async () => {
    const runtime = fakeRuntime({
      "git/pull-request/list": {
        available: false,
        source: null,
        reason: "no GitHub origin remote",
        pullRequests: [],
      },
    });
    render(
      <SettingsDialog
        runtime={runtime}
        project={project}
        settings={settings}
        busy={false}
        onRefresh={vi.fn(async () => {})}
        onUpdate={vi.fn(async () => true)}
        onClose={vi.fn()}
        initialSection="git-prs"
        threadId="thread-1"
      />,
    );
    const dialog = await screen.findByRole(
      "dialog",
      { name: "Settings" },
      { timeout: 5_000 },
    );
    // Git itself works: branches and the working tree still render.
    expect(
      (await within(dialog).findByTestId("git-status-line")).textContent,
    ).toContain("main");
    const note = within(dialog).getByText(/no GitHub origin remote/);
    expect(note.getAttribute("data-git-pr-remote")).toBe("absent");
    expect(within(dialog).queryByText("No open pull requests.")).toBeNull();
  });

  it("states that a Session is needed for Git & PRs when none is active", async () => {
    const dialog = await renderDialog("git-prs");
    const content = settingsContent(dialog);
    expect(within(content).getByText(/Open or start a Session/)).toBeTruthy();
    expect(within(content).queryByTestId("git-status-line")).toBeNull();
    // The section is backed (it works with a Session), so the rail does not
    // tag it "Not available yet".
    const gitButton = within(nav(dialog)).getByRole("button", {
      name: "Git & PRs",
    });
    expect(
      gitButton.querySelector("[data-settings-unavailable-tag]"),
    ).toBeNull();
  });

  it("renders the usage table from the configured models", async () => {
    const dialog = await renderDialog("usage");
    const table = await within(dialog).findByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Model", "Context window", "Max output tokens", "Source"]);
    expect(within(table).getByText("test-model")).toBeTruthy();
    expect(within(table).getByText("200,000")).toBeTruthy();
    expect(within(table).getByText("16,384")).toBeTruthy();
    expect(within(table).getAllByText("catalog")).toHaveLength(2);
    // No fabricated live-usage numbers: the limitation is stated.
    expect(
      within(dialog).getByText(/plus live hosted-message quota/),
    ).toBeTruthy();
  });

  it("renders every backed Organization page with an honest not-configured state", async () => {
    const dialog = await renderDialog();
    const rail = nav(dialog);
    for (const id of [
      "policy",
      "members",
      "billing",
      "activity",
      "audit-log",
    ] as const) {
      const section = SETTINGS_SECTIONS.find((candidate) => candidate.id === id);
      expect(section).toBeTruthy();
      fireEvent.click(
        within(rail).getByRole("button", { name: section!.label }),
      );
      const heading = within(dialog).getByRole("heading", {
        name: section!.label,
      });
      const container = heading.closest("section") as HTMLElement;
      expect(container.getAttribute("data-settings-backing")).toBe(
        "control-plane",
      );
      const body = container.querySelector(
        '[data-settings-state="unconfigured"]',
      );
      expect(body).toBeTruthy();
      expect(body?.textContent ?? "").toMatch(/No control plane is configured/);
      // With no connection there is no fabricated row and no stale placeholder.
      expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
      expect(within(container).queryByText("Not available yet")).toBeNull();
    }
  });

});

describe("Settings search and navigation (D2)", () => {
  it("exposes an accessible search combobox with grouped listbox results and empty state", async () => {
    const dialog = await renderDialog();
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    });
    expect(search.getAttribute("aria-expanded")).toBe("false");
    expect(search.getAttribute("aria-autocomplete")).toBe("list");
    expect(within(dialog).queryByRole("listbox")).toBeNull();

    fireEvent.change(search, { target: { value: "zzzz-no-such-setting" } });
    expect(search.getAttribute("aria-expanded")).toBe("true");
    expect(within(dialog).queryByRole("listbox")).toBeNull();
    const empty = within(dialog).getByText(
      /No settings match "zzzz-no-such-setting"\./,
    );
    expect(empty.getAttribute("role")).toBe("status");

    fireEvent.change(search, { target: { value: "savvy" } });
    const listbox = within(dialog).getByRole("listbox", {
      name: "Settings search results",
    });
    expect(search.getAttribute("aria-controls")).toBe(listbox.id);
    const group = within(listbox).getByRole("group", { name: "General" });
    const option = within(group).getAllByRole("option")[0];
    expect(option.getAttribute("aria-selected")).toBe("true");
    expect(search.getAttribute("aria-activedescendant")).toBe(option.id);
    expect(within(option).getByText("Dirgha Computer Use (Savvy)")).toBeTruthy();
    expect(within(option).getByText(/computer-use safety layer/i)).toBeTruthy();
  });

  it("lands search 'savvy' on the Savvy card with highlight, focus, and breadcrumb", async () => {
    const dialog = await renderDialog();
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    });
    fireEvent.change(search, { target: { value: "savvy" } });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(
      within(nav(dialog))
        .getByRole("button", { name: "General" })
        .getAttribute("data-active"),
    ).toBe("true");
    expect(within(dialog).queryByRole("listbox")).toBeNull();
    const savvyCard = dialog.querySelector<HTMLElement>("#settings-savvy");
    expect(savvyCard).toBeTruthy();
    expect(savvyCard?.getAttribute("data-settings-highlight")).toBe("true");
    expect(document.activeElement).toBe(savvyCard);
    expect(
      within(dialog).getByRole("heading", { name: "Dirgha Computer Use (Savvy)" }),
    ).toBeTruthy();
    const breadcrumbs = within(dialog).getByRole("navigation", {
      name: "Breadcrumbs",
    });
    expect(within(breadcrumbs).getByText("Govern")).toBeTruthy();
    expect(within(breadcrumbs).getByText("Dirgha Computer Use (Savvy)").getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("lands search 'policy' on the Policy section and shows its backed read", async () => {
    const dialog = await renderDialog();
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    });
    fireEvent.change(search, { target: { value: "policy" } });
    const listbox = within(dialog).getByRole("listbox", {
      name: "Settings search results",
    });
    const policyGroup = within(listbox).getByRole("group", { name: "Policy" });
    expect(within(policyGroup).getByText(/control plane/)).toBeTruthy();
    const option = within(policyGroup).getByRole("option", { name: /Policy/ });
    fireEvent.click(option);

    expect(
      within(nav(dialog))
        .getByRole("button", { name: "Policy" })
        .getAttribute("data-active"),
    ).toBe("true");
    expect(
      await within(dialog).findByRole("heading", { name: "Policy" }),
    ).toBeTruthy();
    expect(
      within(settingsContent(dialog)).getByText(
        /No control plane is configured/,
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByRole("listbox")).toBeNull();
    const breadcrumbs = within(dialog).getByRole("navigation", {
      name: "Breadcrumbs",
    });
    expect(
      within(breadcrumbs)
        .getByRole("button", { name: "Policy" })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  it("moves through results with arrow keys and keeps aria-activedescendant in sync", async () => {
    const dialog = await renderDialog();
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    });
    fireEvent.change(search, { target: { value: "model" } });
    const listbox = within(dialog).getByRole("listbox", {
      name: "Settings search results",
    });
    const options = within(listbox).getAllByRole("option");
    expect(options.length).toBeGreaterThan(1);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(search.getAttribute("aria-activedescendant")).toBe(options[0].id);

    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    expect(search.getAttribute("aria-activedescendant")).toBe(options[1].id);

    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(options[0].getAttribute("aria-selected")).toBe("true");
  });

  it("closes the results on Escape before the dialog itself", async () => {
    const onClose = vi.fn();
    const dialog = await renderDialog(undefined, onClose);
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    });
    fireEvent.change(search, { target: { value: "savvy" } });
    expect(within(dialog).getByRole("listbox")).toBeTruthy();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(within(dialog).queryByRole("listbox")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("starts on the dialog heading, contains Tab, and restores the opener on close", async () => {
    const opener = document.createElement("button");
    opener.textContent = "Open Settings";
    document.body.append(opener);
    opener.focus();
    try {
      const dialog = await renderDialog();
      expect(document.activeElement).toBe(
        within(dialog).getByRole("heading", { name: "Settings" }),
      );

      const scope = within(dialog).getByRole("combobox", { name: "Write to" });
      scope.focus();
      fireEvent.keyDown(scope, { key: "Tab", shiftKey: true });
      const wrappedLast = document.activeElement;
      expect(wrappedLast).not.toBe(scope);
      expect(dialog.contains(wrappedLast)).toBe(true);
      fireEvent.keyDown(wrappedLast as HTMLElement, { key: "Tab" });
      expect(document.activeElement).toBe(scope);

      cleanup();
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it("focuses search on / unless the user is typing in a control", async () => {
    const dialog = await renderDialog();
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    });
    const select = within(dialog).getByRole("combobox", {
      name: "Default Session access",
    });
    select.focus();
    fireEvent.keyDown(select, { key: "/" });
    expect(document.activeElement).toBe(select);

    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).toBe(search);
  });

  it("focuses search on Ctrl+, and Cmd+, while open", async () => {
    const dialog = await renderDialog();
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    }) as HTMLInputElement;
    const close = within(dialog).getByRole("button", {
      name: "Close settings",
    });

    fireEvent.change(search, { target: { value: "agent" } });
    close.focus();
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(document.activeElement).toBe(search);
    expect(search.selectionStart).toBe(0);
    expect(search.selectionEnd).toBe(5);

    close.focus();
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(document.activeElement).toBe(search);
  });

  it("opens from a hash deep link on the targeted section and card", async () => {
    window.history.replaceState(null, "", "#settings/policy");
    const policyDialog = await renderDialog();
    expect(
      within(nav(policyDialog))
        .getByRole("button", { name: "Policy" })
        .getAttribute("data-active"),
    ).toBe("true");
    expect(
      await within(policyDialog).findByRole("heading", { name: "Policy" }),
    ).toBeTruthy();
    expect(
      within(settingsContent(policyDialog)).getByText(
        /No control plane is configured/,
      ),
    ).toBeTruthy();

    cleanup();
    window.history.replaceState(
      null,
      "",
      "#settings/general/settings-savvy",
    );
    const savvyDialog = await renderDialog();
    expect(
      within(nav(savvyDialog))
        .getByRole("button", { name: "General" })
        .getAttribute("data-active"),
    ).toBe("true");
    const savvyCard =
      savvyDialog.querySelector<HTMLElement>("#settings-savvy");
    expect(savvyCard?.getAttribute("data-settings-highlight")).toBe("true");
  });

  it("breadcrumb links navigate back to sections and clear the highlight", async () => {
    const dialog = await renderDialog();
    const search = within(dialog).getByRole("combobox", {
      name: "Search settings",
    });
    fireEvent.change(search, { target: { value: "savvy" } });
    fireEvent.keyDown(search, { key: "Enter" });
    const breadcrumbs = within(dialog).getByRole("navigation", {
      name: "Breadcrumbs",
    });
    expect(
      dialog
        .querySelector("#settings-savvy")
        ?.getAttribute("data-settings-highlight"),
    ).toBe("true");

    fireEvent.click(within(breadcrumbs).getByRole("button", { name: "General" }));
    expect(
      dialog
        .querySelector("#settings-savvy")
        ?.getAttribute("data-settings-highlight"),
    ).toBeNull();
    expect(
      within(breadcrumbs)
        .getByRole("button", { name: "General" })
        .getAttribute("aria-current"),
    ).toBe("page");

    fireEvent.click(
      within(breadcrumbs).getByRole("button", { name: "Settings" }),
    );
    expect(
      within(nav(dialog))
        .getByRole("button", { name: "General" })
        .getAttribute("data-active"),
    ).toBe("true");
  });
});

describe("Settings dialog narrow-width layout", () => {
  it("stacks the body and turns the rail horizontal instead of squeezing content", () => {
    const css = projectFile("src/features/settings/SettingsDialog.module.css");
    const media = css.indexOf("@media (max-width: 560px)");
    expect(media).toBeGreaterThanOrEqual(0);
    const narrow = css.slice(media);

    // One column: the content gets the dialog's full width.
    expect(narrow).toMatch(
      /\.body\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
    );
    // The rail stays reachable as a horizontal, scrollable strip.
    expect(narrow).toMatch(/\.rail\s*\{[^}]*flex-direction:\s*row/);
    expect(narrow).toMatch(/\.rail\s*\{[^}]*overflow-x:\s*auto/);
    expect(narrow).not.toMatch(/\.rail\s*\{[^}]*display:\s*none/);
  });
});
