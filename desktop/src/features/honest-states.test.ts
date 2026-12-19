/**
 * Honest-state audit for async desktop surfaces.
 *
 * Every component that awaits a transport call has to say, in words, what is
 * happening: loading, empty, error, offline, unavailable. Colour and spinners
 * alone are not a state. This test discovers async surfaces from source,
 * requires each of them to be classified here, and ratchets the documented
 * gaps: a new unclassified surface fails, and a gap that gets fixed fails
 * until its entry is removed.
 *
 * The evidence check reads string literals and JSX text (not identifiers), so
 * `isLoading` does not count as a loading state but "Loading…" does.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { describe, expect, it } from "vitest";

type State = "loading" | "empty" | "error" | "offline" | "unavailable";
type Kind = "data" | "action" | "render";

const STATES: State[] = ["loading", "empty", "error", "offline", "unavailable"];

const WORDS: Record<State, RegExp> = {
  loading: /\bloading\b/i,
  empty: /\bempty\b/i,
  error: /\berror\b|\bfailed\b|\bcouldn.t\b|\bwent wrong\b/i,
  offline: /\boffline\b/i,
  unavailable: /\bunavailable\b|\bnot available\b/i,
};

/** data = loads something to show; action = submits or edits; render = no remote state. */
const REQUIRED: Record<Kind, State[]> = {
  data: STATES,
  action: ["loading", "error", "offline", "unavailable"],
  render: [],
};

// One entry per async surface found in desktop/src/features, with the gaps
// that remain today. Reasons are the audit result, not a waiver: each one is
// a place where the surface does not yet have an honest worded state.
const SURFACES: Record<string, { kind: Kind; gaps?: Partial<Record<State, string>> }> = {
  "features/agents/AgentPanelPage.tsx": {
    kind: "data",
    gaps: { offline: "no offline branch yet", unavailable: "no unavailable branch yet" },
  },
  "features/agents/AvatarHub.tsx": {
    kind: "data",
    gaps: { unavailable: "no unavailable branch yet" },
  },
  "features/agents/AvatarTeamsSection.tsx": {
    kind: "data",
    gaps: { offline: "no offline branch yet" },
  },
  "features/agents/AvatarsPage.tsx": { kind: "data" },
  "features/agents/MultiAgentBoard.tsx": {
    kind: "data",
    gaps: { offline: "no offline branch yet", unavailable: "no unavailable branch yet" },
  },
  "features/execution/Composer.tsx": {
    kind: "action",
    gaps: {
      error: "no error state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/execution/ModelPicker.tsx": {
    kind: "action",
    gaps: {
      error: "no error state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/inspector/ArtifactPreview.tsx": {
    kind: "data",
    gaps: {
      empty: "no empty state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/inspector/BrowserProofPanel.tsx": {
    kind: "data",
    gaps: { offline: "no offline branch yet" },
  },
  "features/inspector/CheckpointsPanel.tsx": {
    kind: "data",
    gaps: { offline: "no offline branch yet", unavailable: "no unavailable branch yet" },
  },
  "features/inspector/Inspector.tsx": {
    kind: "data",
    gaps: {
      loading: "no loading state yet",
      empty: "no empty state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/issues/IssuesPage.tsx": {
    kind: "data",
    gaps: { offline: "no offline branch yet", unavailable: "no unavailable branch yet" },
  },
  "features/navigation/SessionRow.tsx": { kind: "render" },
  "features/science/SciencePanelPage.tsx": {
    kind: "data",
    gaps: { offline: "no offline branch yet", unavailable: "no unavailable branch yet" },
  },
  "features/settings/AppearanceSettings.tsx": {
    kind: "action",
    gaps: {
      loading: "no loading state yet",
      error: "no error state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/settings/ProviderLogin.tsx": {
    kind: "action",
    gaps: {
      loading: "no loading state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/settings/SettingsDialog.tsx": {
    kind: "action",
    gaps: {
      loading: "no loading state yet",
      error: "no error state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/settings/sections/AgentModelCard.tsx": {
    kind: "action",
    gaps: { error: "no error state yet", offline: "no offline branch yet" },
  },
  "features/settings/sections/DefaultPresetCard.tsx": {
    kind: "action",
    gaps: {
      loading: "no loading state yet",
      error: "no error state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/settings/sections/PresetsSection.tsx": {
    kind: "action",
    gaps: {
      loading: "no loading state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/settings/sections/ServiceCard.tsx": {
    kind: "action",
    gaps: {
      loading: "no loading state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/settings/sections/UsageSection.tsx": {
    kind: "data",
    gaps: {
      empty: "no empty state yet",
      error: "no error state yet",
      offline: "no offline branch yet",
    },
  },
  "features/shell/SidePane.tsx": {
    kind: "data",
    gaps: {
      loading: "no loading state yet",
      empty: "no empty state yet",
      error: "no error state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/thread/MarkdownContent.tsx": { kind: "render" },
  "features/thread/TrustFolderDialog.tsx": {
    kind: "action",
    gaps: {
      error: "no error state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
  "features/workbench/TerminalPanel.tsx": {
    kind: "action",
    gaps: {
      loading: "no loading state yet",
      offline: "no offline branch yet",
      unavailable: "no unavailable branch yet",
    },
  },
};

function projectRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, "src", "features"))) return dir;
    if (existsSync(join(dir, "desktop", "src", "features"))) return join(dir, "desktop");
    const parent = dirname(dir);
    if (parent === dir) throw new Error("desktop/src/features not found");
    dir = parent;
  }
}

const DESKTOP = projectRoot();

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".tsx") && !entry.includes(".test.")) out.push(full);
  }
  return out;
}

function relativeToDesktop(file: string): string {
  return relative(join(DESKTOP, "src"), file).split(sep).join("/");
}

/** Source that can put words on screen: literals and JSX text, not identifiers. */
function visibleText(source: string): string {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  const literals = [...withoutComments.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)].map(
    (match) => match[1] ?? match[2] ?? match[3] ?? "",
  );
  const jsxText = [...withoutComments.matchAll(/>([^<>{}]+)</g)].map((match) => match[1]);
  return [...literals, ...jsxText].join("\n");
}

function missingStates(file: string, kind: Kind): State[] {
  const words = visibleText(readFileSync(file, "utf8"));
  return REQUIRED[kind].filter((state) => !WORDS[state].test(words));
}

describe("async surface honest states", () => {
  const asyncFiles = walk(join(DESKTOP, "src", "features")).filter((file) => {
    const source = readFileSync(file, "utf8");
    return (
      source.includes("useEffect(") &&
      /await |\.then\(|transport\.[a-zA-Z]+\(|fetch\(/.test(source)
    );
  });
  const discovered = asyncFiles.map(relativeToDesktop).sort();

  it("classifies every async surface", () => {
    expect(discovered).toEqual(Object.keys(SURFACES).sort());
  });

  it("covers every required state or documents the gap", () => {
    const failures: string[] = [];
    for (const [file, entry] of Object.entries(SURFACES)) {
      const missing = missingStates(join(DESKTOP, "src", file), entry.kind);
      const documented = entry.gaps ?? {};
      for (const state of missing) {
        if (!documented[state]) failures.push(`${file}: undocumented ${state} gap`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("has no stale gap entries", () => {
    const stale: string[] = [];
    for (const [file, entry] of Object.entries(SURFACES)) {
      const missing = new Set(missingStates(join(DESKTOP, "src", file), entry.kind));
      for (const state of Object.keys(entry.gaps ?? {})) {
        if (!missing.has(state as State)) stale.push(`${file}: ${state} is covered now, drop it`);
      }
    }
    expect(stale).toEqual([]);
  });

  it("keeps the shared HonestState component complete", () => {
    const source = readFileSync(join(DESKTOP, "src", "components", "HonestState.tsx"), "utf8");
    for (const state of STATES) expect(source).toContain(`${state}: {`);
  });
});
