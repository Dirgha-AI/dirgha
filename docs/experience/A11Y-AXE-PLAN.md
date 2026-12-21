# Desktop accessibility axe sweep plan

**Status: planned, not yet implemented.** As of 2026-12-21 this worktree has
no axe library in the Desktop dependency graph, so this lane did **not** edit
`desktop/package.json` or `desktop/package-lock.json`. It added only a
dependency-free semantic test and this plan.

Related documents:
[`docs/experience/KEYBOARD-AND-A11Y.md`](KEYBOARD-AND-A11Y.md) (P0-2 tracks
the missing axe artifact), [`docs/experience/INDUSTRY-STANDARDS.md`](INDUSTRY-STANDARDS.md),
[`docs/experience/HIG-CHECKLIST.md`](HIG-CHECKLIST.md).

## 1. What exists today (checked 2026-12-21)

| Check | Result |
|---|---|
| `desktop/package.json` devDependencies | `@eslint/js`, `@playwright/test`, `@tauri-apps/cli`, `@testing-library/react`, `@types/node`, `@types/react`, `@types/react-dom`, `@vitejs/plugin-react`, `jsdom`, `json-schema-to-typescript`, `typescript`, `vite`, `vitest`. **No `axe-core`, `vitest-axe` or `jest-axe`.** |
| `desktop/package-lock.json` | No match for `axe-core`, `vitest-axe` or `jest-axe`. |
| `desktop/node_modules` and repo-root `node_modules` | No `axe-core`, `vitest-axe` or `jest-axe` directory. |
| `desktop/src` before this lane | 0 `axe` references. The new file `desktop/src/features/__tests__/a11y-semantics.test.tsx` is dependency-free role/name coverage, not an axe sweep. |
| `scripts/capture-lab-console-screens.mjs` | Optional axe lookup (`findAxe()`): resolves `axe-core` from the repo root `node_modules`, `AXE_PATH`, or a Lighthouse path; otherwise logs `axe skipped (axe-core not found)` and does not fail. It covers the lab console only, not Desktop or the web build. |
| `desktop/evidence/a11y/` | Does not exist; no committed axe JSON or HTML artifact. |

### Existing harness to reuse

- `desktop/vite.config.ts` holds the Desktop Vitest config: `environment: "jsdom"`,
  `exclude: ["node_modules/**", "e2e/**"]`, and
  `setupFiles: ["./src/app/i18n-test-setup.ts"]`.
- `.github/workflows/ci.yml` job `desktop` runs from `desktop/`:
  `npm ci`, `npm run typecheck`, `npm test` (which is `vitest run`), then
  `npm run build:web`. A new `*.test.tsx` under `desktop/src` is picked up by
  `npm test` with no workflow change.
- `desktop/src/features/settings/SettingsDialog.test.tsx` provides the
  `fakeRuntime()`, `settings`, `project`, `renderDialog()` pattern, the
  `scrollIntoView` stub and the locale/hash reset. It already asserts the
  Settings dialog name, rail, search combobox/listbox wiring and placeholders,
  but not `aria-modal`, the `aria-labelledby`/heading link, or the Clear search
  button.
- `desktop/src/features/navigation/CommandPalette.test.tsx` provides
  `makeContext()`, the `project`/`thread` fixtures, `ResizeObserver` and
  `scrollIntoView` stubs, `localStorage.clear()`, and
  `__resetEscapeLayersForTests()` / `__resetDialogsForTests()` cleanup. It
  queries the palette by dialog name and exercises keyboard/filter behaviour,
  but does not assert the combobox/listbox/group/option roles or
  `aria-disabled` on unavailable commands.
- `desktop/src/features/inspector/Inspector.test.tsx` mounts `Inspector` with a
  mocked `../workbench/LocalMonacoEditor` and a `workbenchRuntime()`. It is
  heavier than the two overlays above (workbench state, file/diff effects,
  editor tabs). Cover Settings and the palette first; add Inspector only if the
  axe run stays small and deterministic.
- `desktop/src/components/Dialog.tsx` sets `role="dialog"`, `tabIndex={-1}`,
  and `aria-modal={backdropClassName !== undefined ? true : undefined}`; it
  takes `labelledBy` or `label`. Settings uses `labelledBy`, the palette uses
  `label`.

## 2. Step 1 — add axe-core to the Desktop workspace

Run on Linux or an mlai cloud sandbox, not the laptop (laptop policy). Do not
hand-edit the lockfile.

```bash
cd desktop
npm install --save-dev --save-exact axe-core
npm ls axe-core
```

Commit the resulting `desktop/package.json` and `desktop/package-lock.json`.
Use `axe-core` directly via `axe.run`; `vitest-axe` or `jest-axe` are optional
matcher wrappers and are not required. Adding `axe-core` under `desktop/` does
not change the repo-root lookup in `scripts/capture-lab-console-screens.mjs`
unless that script is pointed at it with `AXE_PATH` or the dependency is also
installed at the root.

## 3. Step 2 — create the axe test

Create `desktop/src/features/__tests__/a11y-axe.test.tsx` beside the
dependency-free semantic test. The proposed file below duplicates the small
fixture block on purpose so it can be dropped in without touching shared test
helpers. It disables only `color-contrast` because jsdom has no layout or
canvas; colour contrast stays covered by the token gate and the browser audit.

```tsx
/**
 * Focused axe-core sweep for the two highest-risk desktop overlays.
 * Requires axe-core in desktop devDependencies (see
 * docs/experience/A11Y-AXE-PLAN.md). jsdom has no layout, so color-contrast is
 * disabled here; real-browser contrast and focus checks stay in the Playwright
 * audit.
 */
import { cleanup, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../app/escapeLayer";
import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { __resetDialogsForTests } from "../../components/dialogStack";
import type { Project, SettingsSnapshot, Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { CommandPalette } from "../navigation/CommandPalette";
import type { CommandContext } from "../navigation/commands";
import { SettingsDialog } from "../settings/SettingsDialog";

const settings: SettingsSnapshot = {
  configPath: "/tmp/deepcode_config.json",
  configRevision: "rev-test",
  agents: { defaults: { model: "test-model", maxTokens: 8192 } },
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
    { id: "test-model", contextWindow: 200000, maxOutputTokens: 16384, source: "catalog" },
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
    "provider/list": { connections: [], templates: [], configPath: "", credentialPath: "" },
    "skills/list": { skills: [], warnings: [], catalogRevision: "", authoringSkillId: null },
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

async function expectNoSeriousOrCritical(container: HTMLElement) {
  const results = await axe.run(container, {
    rules: {
      // jsdom has no layout/canvas; contrast is covered by the token gate and
      // the real-browser audit.
      "color-contrast": { enabled: false },
    },
  });
  const blocking = results.violations.filter(
    (violation) => violation.impact === "serious" || violation.impact === "critical",
  );
  expect(
    blocking.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => node.target),
    })),
    JSON.stringify(results.violations, null, 2),
  ).toEqual([]);
}

beforeAll(() => {
  initI18n();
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
    await expectNoSeriousOrCritical(container);
  });

  it("CommandPalette has no serious or critical violations", async () => {
    const { container } = render(
      <CommandPalette open onClose={vi.fn()} context={makeContext()} />,
    );
    await screen.findByRole("dialog", { name: "Command palette" });
    await expectNoSeriousOrCritical(container);
  });
});
```

## 4. Step 3 — run, triage and wire into CI

On Linux or an mlai cloud sandbox:

```bash
cd desktop
npx vitest run src/features/__tests__/a11y-axe.test.tsx
npx vitest run src/features/__tests__/a11y-semantics.test.tsx
npm run typecheck
```

The existing `desktop` job in `.github/workflows/ci.yml` already runs
`npm test` after `npm ci`, so the new test runs in CI once the dependency and
test file are committed. No workflow edit is needed for the jsdom component
sweep.

First-run triage rule: do not add blanket rule disables. Only `color-contrast`
is disabled above for the jsdom limitation. If axe reports a serious or
critical violation in a component, fix the markup or record the exact rule,
node target and owner in the issue before merging. The sweep is expected to
surface real findings first, especially around cmdk's hidden label and generic
wrapper elements; those are findings to fix, not reasons to weaken the gate.

## 5. Step 4 — close P0-2 with a real-browser artifact

The jsdom test above is a component regression guard, not a committed axe
artifact. To close P0-2 in `docs/experience/KEYBOARD-AND-A11Y.md`:

1. Add a Chromium/Playwright pass that loads the built Desktop web shell
   (`npm run build:web` in `desktop/`) and the lab console at 320, 768 and 1440
   px, injects `axe-core`, and runs the WCAG 2 A/AA and 2.1 A/AA tags.
2. Make a missing axe-core a hard failure instead of the current
   `axe skipped (axe-core not found)` path in `scripts/capture-lab-console-screens.mjs`.
3. Commit the JSON result to the planned path
   `desktop/evidence/a11y/axe-report.json` (planned; the directory does not
   exist yet), with tool version, URL/build id, widths and violation counts.
4. Only after that artifact exists, update the axe row and P0-2 in
   `docs/experience/KEYBOARD-AND-A11Y.md`.

## 6. What this lane added instead

Because adding dependencies is out of scope for this lane, it added
`desktop/src/features/__tests__/a11y-semantics.test.tsx`. It asserts, without
new dependencies:

- Settings dialog: `aria-modal="true"`, `aria-labelledby` pointing at the
  level-one `Settings` heading, the named sections navigation, and the named
  `Clear search` button that resets the query and restores focus to the
  search combobox.
- Command palette: `aria-modal="true"`, the cmdk combobox name and
  `aria-controls` link to the listbox, the listbox `aria-activedescendant`
  pointing at the selected `role="option"`, named `role="group"` command
  groups, and `aria-disabled="true"` on an unavailable command.

Exact commands for this lane's file (run on Linux/CI, not the laptop):

```bash
cd desktop
npx vitest run src/features/__tests__/a11y-semantics.test.tsx
```

CI equivalent: the `desktop` job's `npm test` step (working directory
`desktop`). Laptop policy: this lane did not execute Vitest or `tsc` locally;
it ran only light syntax/parse checks and the docs gates.
