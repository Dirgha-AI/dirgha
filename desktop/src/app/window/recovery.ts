import type { WorkspaceRoot } from "./multiRoot";
import {
  SESSION_STATE_KEY,
  type DisplayInfo,
  type StateStore,
  type WindowState,
} from "./types";
import { defaultWindowState, normalizeWindowState } from "./windowState";

/** Bumped when the snapshot shape changes; older snapshots fall back to a
 * fresh session instead of being half-read. */
export const SESSION_VERSION = 1;

export interface WindowSession {
  label: string;
  state: WindowState;
}

/** What a relaunch restores after a crash or a normal quit. */
export interface SessionSnapshot {
  version: typeof SESSION_VERSION;
  windows: WindowSession[];
  roots: WorkspaceRoot[];
  activeRootId: string | null;
  savedAt: string;
}

export type RestoreSource = "saved" | "missing" | "corrupt";

export interface RestoreResult {
  snapshot: SessionSnapshot;
  source: RestoreSource;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRoots(value: unknown): WorkspaceRoot[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const roots: WorkspaceRoot[] = [];
  for (const candidate of value) {
    if (
      !isRecord(candidate) ||
      typeof candidate.id !== "string" ||
      candidate.id.length === 0 ||
      typeof candidate.path !== "string" ||
      typeof candidate.name !== "string" ||
      !isRecord(candidate.settings)
    ) {
      return null;
    }
    const settings: Record<string, string> = {};
    for (const [key, setting] of Object.entries(candidate.settings)) {
      if (typeof setting !== "string") return null;
      settings[key] = setting;
    }
    roots.push({
      id: candidate.id,
      path: candidate.path,
      name: candidate.name,
      settings,
    });
  }
  return roots;
}

/** A saved snapshot, or null when it is corrupt, from another version, or
 * empty. Never throws: a broken file must not block a launch. */
export function parseSessionSnapshot(
  raw: string | null,
  displays: readonly DisplayInfo[],
): SessionSnapshot | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== SESSION_VERSION) return null;
  if (!Array.isArray(value.windows) || value.windows.length === 0) return null;
  const windows: WindowSession[] = [];
  for (const candidate of value.windows) {
    if (
      !isRecord(candidate) ||
      typeof candidate.label !== "string" ||
      candidate.label.length === 0 ||
      !isRecord(candidate.state)
    ) {
      return null;
    }
    windows.push({
      label: candidate.label,
      state: normalizeWindowState(candidate.state, displays),
    });
  }
  const roots = parseRoots(value.roots);
  if (!roots) return null;
  const activeRootId =
    typeof value.activeRootId === "string" &&
    roots.some((root) => root.id === value.activeRootId)
      ? value.activeRootId
      : (roots[0]?.id ?? null);
  return {
    version: SESSION_VERSION,
    windows,
    roots,
    activeRootId,
    savedAt: typeof value.savedAt === "string" ? value.savedAt : "",
  };
}

export function defaultSessionSnapshot(
  displays: readonly DisplayInfo[],
): SessionSnapshot {
  return {
    version: SESSION_VERSION,
    windows: [{ label: "main", state: defaultWindowState(displays) }],
    roots: [],
    activeRootId: null,
    savedAt: "",
  };
}

/**
 * Persists the session (windows, workspace roots, active root) so a kill is
 * survivable.
 *
 * Changes are captured first and written on flush (the host calls it on a
 * debounce or before quit), so a burst of window moves is one write. What was
 * never flushed is what a kill loses: restore() then returns the last written
 * snapshot, or defaults when there is none.
 */
export class SessionRecovery {
  private pending: SessionSnapshot | null = null;

  constructor(
    private readonly store: StateStore,
    private readonly displays: () => readonly DisplayInfo[],
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /** Remember the current session; nothing is written yet. */
  capture(session: Pick<SessionSnapshot, "windows" | "roots" | "activeRootId">): void {
    this.pending = {
      version: SESSION_VERSION,
      windows: session.windows,
      roots: session.roots,
      activeRootId: session.activeRootId,
      savedAt: this.now(),
    };
  }

  /** Write the captured session. False when nothing changed since the last
   * write. */
  flush(): boolean {
    if (!this.pending) return false;
    this.store.setItem(SESSION_STATE_KEY, JSON.stringify(this.pending));
    this.pending = null;
    return true;
  }

  /** What a new process should show: the written snapshot, or defaults with
   * the reason when it is missing or corrupt. */
  restore(): RestoreResult {
    const raw = this.store.getItem(SESSION_STATE_KEY);
    const snapshot = parseSessionSnapshot(raw, this.displays());
    if (snapshot) return { snapshot, source: "saved" };
    return {
      snapshot: defaultSessionSnapshot(this.displays()),
      source: raw === null ? "missing" : "corrupt",
    };
  }
}
