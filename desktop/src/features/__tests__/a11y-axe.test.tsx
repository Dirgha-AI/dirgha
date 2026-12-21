/**
 * Focused axe-core sweep for the two highest-risk desktop overlays.
 *
 * See docs/experience/A11Y-AXE-PLAN.md. This runs axe-core directly in jsdom
 * (no vitest-axe / jest-axe wrapper) and fails on any `serious` or `critical`
 * violation. It also writes a deterministic machine-readable artifact to
 * desktop/evidence/a11y/axe-report.json with the axe-core version, per
 * component violation counts and the exact rule ids/nodes that fired.
 *
 * jsdom limits: there is no layout, paint or canvas, so `color-contrast` is
 * disabled here (contrast stays covered by the token gate and the browser
 * audit). axe in jsdom also cannot judge focus visibility, keyboard order,
 * target size, animation or real screen-reader output; those remain in the
 * real-browser audit tracked by P0-1/P0-2.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { cleanup, render, screen } from "@testing-library/react";
import axe from "axe-core";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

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

// Vitest runs from desktop/ (npm test / npx vitest run in desktop). Fall back
// to <cwd>/desktop if invoked from the repository root.
const DESKTOP_ROOT =
  basename(process.cwd()) === "desktop"
    ? process.cwd()
    : resolve(process.cwd(), "desktop");
const REPORT_PATH = resolve(
  DESKTOP_ROOT,
  "evidence",
  "a11y",
  "axe-report.json",
);

type ImpactCounts = {
  critical: number;
  serious: number;
  moderate: number;
  minor: number;
  total: number;
};

type ViolationDetail = {
  id: string;
  impact: string | null;
  help: string;
  nodes: string[];
};

type ComponentReport = {
  component: string;
  root: string;
  violations: ImpactCounts;
  seriousOrCritical: number;
  violationIds: string[];
  incompleteIds: string[];
  passes: number;
  incomplete: number;
  inapplicable: number;
  details: ViolationDetail[];
};

const componentReports: ComponentReport[] = [];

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

function countImpacts(results: axe.AxeResults): ImpactCounts {
  const counts: ImpactCounts = {
    critical: 0,
    serious: 0,
    moderate: 0,
    minor: 0,
    total: results.violations.length,
  };
  for (const violation of results.violations) {
    if (violation.impact === "critical") counts.critical += 1;
    else if (violation.impact === "serious") counts.serious += 1;
    else if (violation.impact === "moderate") counts.moderate += 1;
    else if (violation.impact === "minor") counts.minor += 1;
  }
  return counts;
}

async function runAxeSweep(
  component: string,
  root: string,
  container: HTMLElement,
): Promise<axe.AxeResults> {
  const results = await axe.run(container, {
    rules: {
      // jsdom has no layout/canvas; contrast is covered by the token gate and
      // the real-browser audit.
      "color-contrast": { enabled: false },
    },
  });

  // Guard against a silent no-op: axe must actually have evaluated rules.
  expect(results.testEngine.name).toBe("axe-core");
  expect(
    results.passes.length +
      results.violations.length +
      results.incomplete.length,
  ).toBeGreaterThan(0);

  const violations = countImpacts(results);
  const seriousOrCritical = violations.critical + violations.serious;
  const details: ViolationDetail[] = [...results.violations]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((violation) => ({
      id: violation.id,
      impact: violation.impact ?? null,
      help: violation.help,
      nodes: violation.nodes
        .flatMap((node) => node.target.map((target) => String(target)))
        .sort(),
    }));

  componentReports.push({
    component,
    root,
    violations,
    seriousOrCritical,
    violationIds: results.violations.map((violation) => violation.id).sort(),
    incompleteIds: results.incomplete.map((rule) => rule.id).sort(),
    passes: results.passes.length,
    incomplete: results.incomplete.length,
    inapplicable: results.inapplicable.length,
    details,
  });

  const blocking = results.violations.filter(
    (violation) =>
      violation.impact === "serious" || violation.impact === "critical",
  );
  expect(
    blocking.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => node.target),
    })),
    `axe found serious/critical violations in ${component}: ${JSON.stringify(
      results.violations,
      null,
      2,
    )}`,
  ).toEqual([]);

  return results;
}

function writeReport(): void {
  const sorted = [...componentReports].sort((a, b) =>
    a.component.localeCompare(b.component),
  );
  const totals: ImpactCounts = {
    critical: 0,
    serious: 0,
    moderate: 0,
    minor: 0,
    total: 0,
  };
  for (const report of sorted) {
    totals.critical += report.violations.critical;
    totals.serious += report.violations.serious;
    totals.moderate += report.violations.moderate;
    totals.minor += report.violations.minor;
    totals.total += report.violations.total;
  }
  const axeVersion = (axe as { version?: string }).version ?? "unknown";
  const artifact = {
    schema: "dirgha.desktop.a11y.axe-report/1",
    generator: "desktop/src/features/__tests__/a11y-axe.test.tsx",
    axeCoreVersion: axeVersion,
    environment: "jsdom",
    disabledRules: [
      {
        id: "color-contrast",
        reason:
          "jsdom has no layout or canvas; contrast is covered by the token gate and the real-browser audit",
      },
    ],
    components: sorted,
    totals,
    seriousOrCritical: totals.critical + totals.serious,
  };
  mkdirSync(dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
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

afterAll(() => {
  writeReport();
});

describe("axe-core component sweep", () => {
  it("SettingsDialog has no serious or critical violations", async () => {
    const { container } = render(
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
    await screen.findByRole("dialog", { name: "Settings" }, { timeout: 5_000 });
    await runAxeSweep("SettingsDialog", "settings dialog", container);
  }, 15_000);

  it("CommandPalette has no serious or critical violations", async () => {
    const { container } = render(
      <CommandPalette open onClose={vi.fn()} context={makeContext()} />,
    );
    await screen.findByRole("dialog", { name: "Command palette" });
    await runAxeSweep("CommandPalette", "command palette dialog", container);
  }, 15_000);
});
