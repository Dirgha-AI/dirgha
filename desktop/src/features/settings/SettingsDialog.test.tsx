/**
 * T-238 — Settings IA: Agent / Review / Organization groups, every
 * section navigable, the context meter on Instructions, the usage table
 * in Organization > Usage, and honest "Not available yet" placeholders
 * (with no buttons) for sections that have no backing feature yet.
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
  settingsSectionsForGroup,
  type SettingsSectionId,
} from "./settingsSections";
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

async function renderDialog(initialSection?: SettingsSectionId) {
  render(
    <SettingsDialog
      runtime={fakeRuntime()}
      project={project}
      settings={settings}
      busy={false}
      onRefresh={vi.fn(async () => {})}
      onUpdate={vi.fn(async () => true)}
      onClose={vi.fn()}
      initialSection={initialSection}
    />,
  );
  return screen.findByRole("dialog", { name: "Settings" }, { timeout: 5_000 });
}

function nav(dialog: HTMLElement) {
  return within(dialog).getByRole("navigation", { name: "Settings sections" });
}

beforeAll(() => {
  initI18n();
});

beforeEach(() => {
  __setLocaleForTests("en");
});

afterEach(cleanup);

describe("settings section registry (T-238 IA)", () => {
  it("groups sections exactly as Agent / Review / Organization", () => {
    expect(SETTINGS_GROUPS.map((group) => group.label)).toEqual([
      "Agent",
      "Review",
      "Organization",
    ]);
    expect(
      settingsSectionsForGroup("agent").map((section) => section.label),
    ).toEqual(["Instructions", "Skills", "Plugins", "Sessions", "Git & PRs"]);
    expect(
      settingsSectionsForGroup("review").map((section) => section.label),
    ).toEqual(["Repositories", "Agent config"]);
    expect(
      settingsSectionsForGroup("organization").map(
        (section) => section.label,
      ),
    ).toEqual([
      "General",
      "Notifications",
      "Keyboard",
      "Identity & access",
      "Policy",
      "Members",
      "Billing",
      "Usage",
      "Activity",
      "Audit log",
    ]);
  });

  it("marks only Git & PRs and the unbacked Organization sections unavailable", () => {
    expect(
      SETTINGS_SECTIONS.filter(
        (section) => section.availability === "unavailable",
      ).map((section) => section.id),
    ).toEqual([
      "git-prs",
      "identity-access",
      "policy",
      "members",
      "billing",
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
    for (const group of ["Agent", "Review", "Organization"]) {
      expect(within(rail).getByText(group)).toBeTruthy();
    }
    expect(
      within(rail)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([
      "Instructions",
      "Skills",
      "Plugins",
      "Sessions",
      "Git & PRs",
      "Repositories",
      "Agent config",
      "General",
      "Notifications",
      "Keyboard",
      "Identity & access",
      "Policy",
      "Members",
      "Billing",
      "Usage",
      "Activity",
      "Audit log",
    ]);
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
      within(dialog).getByRole("heading", { name: "Savvy" }),
    ).toBeTruthy();
    expect(
      within(dialog).getByLabelText(
        "Enable Savvy computer use (experimental)",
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

    // Review > Agent config is the existing Models page under its new name.
    fireEvent.click(
      within(rail).getByRole("button", { name: "Agent config" }),
    );
    expect(
      await within(dialog).findByRole("heading", { name: "AI providers" }),
    ).toBeTruthy();
  });

  it("opens the Keyboard section and cancels capture with Escape without closing settings", async () => {
    const dialog = await renderDialog("keyboard");
    expect(
      await within(dialog).findByRole("heading", { name: "Keyboard" }),
    ).toBeTruthy();
    expect(
      within(dialog).getByRole("table", { name: "Keyboard shortcuts" }),
    ).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Change shortcut for Open command palette",
      }),
    );
    expect(within(dialog).getByText(/Press a shortcut/)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(within(dialog).queryByText(/Press a shortcut/)).toBeNull(),
    );
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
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

  it("renders every unavailable section as an honest placeholder with no buttons", async () => {
    const dialog = await renderDialog();
    const rail = nav(dialog);
    const unavailable = SETTINGS_SECTIONS.filter(
      (section) => section.availability === "unavailable",
    );
    expect(unavailable.length).toBeGreaterThan(0);
    for (const section of unavailable) {
      fireEvent.click(within(rail).getByRole("button", { name: section.label }));
      const heading = await within(dialog).findByRole("heading", {
        name: section.label,
      });
      const container = heading.closest("section");
      expect(container).toBeTruthy();
      expect(within(container as HTMLElement).getByText("Not available yet")).toBeTruthy();
      expect(
        within(container as HTMLElement).queryAllByRole("button"),
      ).toHaveLength(0);
    }
  });
});
