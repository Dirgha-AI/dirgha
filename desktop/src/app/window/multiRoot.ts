/**
 * A window can hold several workspace roots at once (for example a repo and
 * the docs checkout beside it). Each root keeps its own settings overrides,
 * the file tree is grouped by root, and removing one root leaves the others
 * open.
 */

export interface WorkspaceRoot {
  /** Stable identity: the normalized absolute path. */
  id: string;
  path: string;
  name: string;
  /** Per-root overrides on top of the user settings. */
  settings: Record<string, string>;
}

export interface MultiRootState {
  roots: WorkspaceRoot[];
  activeRootId: string | null;
}

export type RootedEntryKind = "file" | "directory";

export interface RootedEntry {
  rootId: string;
  path: string;
  kind: RootedEntryKind;
}

export interface RootGroup {
  root: WorkspaceRoot;
  entries: RootedEntry[];
}

/** Trailing separators are noise; the same folder opened twice is one root. */
export function normalizeRootPath(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  return trimmed.length > 0 ? trimmed : path.trim();
}

/** The last path segment, for the root's label. */
export function rootName(path: string): string {
  const normalized = normalizeRootPath(path);
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? normalized;
}

export const emptyMultiRootState: MultiRootState = {
  roots: [],
  activeRootId: null,
};

/** Open a root, or activate it and merge settings if it is already open. */
export function addWorkspaceRoot(
  state: MultiRootState,
  path: string,
  settings: Record<string, string> = {},
): MultiRootState {
  const normalized = normalizeRootPath(path);
  if (normalized.length === 0) return state;
  const existing = state.roots.find((root) => root.id === normalized);
  if (existing) {
    return {
      roots: state.roots.map((root) =>
        root.id === normalized
          ? { ...root, settings: { ...root.settings, ...settings } }
          : root,
      ),
      activeRootId: normalized,
    };
  }
  const root: WorkspaceRoot = {
    id: normalized,
    path: normalized,
    name: rootName(normalized),
    settings: { ...settings },
  };
  return { roots: [...state.roots, root], activeRootId: root.id };
}

/** Close one root; the others stay open and a neighbor becomes active. */
export function removeWorkspaceRoot(
  state: MultiRootState,
  rootId: string,
): MultiRootState {
  const index = state.roots.findIndex((root) => root.id === rootId);
  if (index === -1) return state;
  const roots = state.roots.filter((root) => root.id !== rootId);
  const activeRootId =
    state.activeRootId === rootId
      ? (roots[Math.min(index, roots.length - 1)]?.id ?? null)
      : state.activeRootId;
  return { roots, activeRootId };
}

export function selectWorkspaceRoot(
  state: MultiRootState,
  rootId: string,
): MultiRootState {
  return state.roots.some((root) => root.id === rootId)
    ? { ...state, activeRootId: rootId }
    : state;
}

export function updateRootSettings(
  state: MultiRootState,
  rootId: string,
  patch: Record<string, string>,
): MultiRootState {
  return {
    ...state,
    roots: state.roots.map((root) =>
      root.id === rootId
        ? { ...root, settings: { ...root.settings, ...patch } }
        : root,
    ),
  };
}

/** The file tree, grouped in root order; entries of unknown roots are
 * dropped and duplicates (a folder listed twice) collapse. */
export function groupEntriesByRoot(
  roots: readonly WorkspaceRoot[],
  entries: readonly RootedEntry[],
): RootGroup[] {
  const groups = new Map<string, RootGroup>(
    roots.map((root) => [root.id, { root, entries: [] }]),
  );
  for (const entry of entries) {
    const group = groups.get(entry.rootId);
    if (!group) continue;
    if (
      group.entries.some(
        (known) => known.path === entry.path && known.kind === entry.kind,
      )
    ) {
      continue;
    }
    group.entries.push(entry);
  }
  for (const group of groups.values()) {
    group.entries.sort(
      (left, right) =>
        left.path.localeCompare(right.path) ||
        (left.kind === right.kind ? 0 : left.kind === "directory" ? -1 : 1),
    );
  }
  return roots.map((root) => groups.get(root.id)!);
}

/** Each root's effective settings: user settings with that root's own
 * overrides on top. One root's overrides never reach another. */
export function resolveRootSettings(
  userSettings: Readonly<Record<string, string>>,
  roots: readonly WorkspaceRoot[],
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    roots.map((root) => [root.id, { ...userSettings, ...root.settings }]),
  );
}

/** The active root's effective settings, or the user settings when no root
 * is open. */
export function activeRootSettings(
  state: MultiRootState,
  userSettings: Readonly<Record<string, string>>,
): Record<string, string> {
  const root = state.roots.find((candidate) => candidate.id === state.activeRootId);
  return root ? { ...userSettings, ...root.settings } : { ...userSettings };
}
