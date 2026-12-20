/**
 * Session tab state for the TUI.
 *
 * A tab is a named view onto one agent session: opening a session that is
 * already tabbed focuses the existing tab instead of duplicating it, the
 * active tab always exists while any tab is open, and closing the active
 * tab falls through to its right neighbour (or left when it was last).
 * Names are unique (auto-suffixed on open) and the whole set round-trips
 * through a versioned JSON snapshot so tabs survive a restart.
 *
 * The class is pure state (injectable clock/id factory); file persistence
 * is a thin wrapper (`saveSessionTabs` / `loadSessionTabs`).
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

export interface SessionTab {
  id: string;
  name: string;
  sessionId: string;
  createdAt: number;
}

export interface SessionTabsSnapshot {
  version: 1;
  activeId: string | null;
  tabs: SessionTab[];
}

export interface SessionTabsOptions {
  clock?: () => number;
  idFactory?: () => string;
  maxTabs?: number;
}

export const DEFAULT_MAX_TABS = 20;
const SNAPSHOT_VERSION = 1;

/** Default persisted location: `~/.dirgha/session-tabs.json`. */
export function sessionTabsPath(): string {
  return join(homedir(), ".dirgha", "session-tabs.json");
}

export class SessionTabs {
  private tabs: SessionTab[] = [];
  private activeId: string | null = null;
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly maxTabs: number;

  constructor(opts: SessionTabsOptions = {}) {
    this.clock = opts.clock ?? (() => Date.now());
    this.idFactory =
      opts.idFactory ??
      (() => `tab-${randomUUID().slice(0, 8)}`);
    this.maxTabs = opts.maxTabs ?? DEFAULT_MAX_TABS;
  }

  private nextId(): string {
    let id = this.idFactory();
    while (this.tabs.some((t) => t.id === id)) id = this.idFactory();
    return id;
  }

  private uniqueName(base: string): string {
    const wanted = base.trim() || "session";
    if (!this.tabs.some((t) => t.name === wanted)) return wanted;
    for (let n = 2; ; n++) {
      const candidate = `${wanted} (${n})`;
      if (!this.tabs.some((t) => t.name === candidate)) return candidate;
    }
  }

  private resolve(target: string): SessionTab {
    const asIndex = Number.parseInt(target, 10);
    const byId = this.tabs.find((t) => t.id === target);
    if (byId) return byId;
    const byName = this.tabs.find((t) => t.name === target);
    if (byName) return byName;
    if (String(asIndex) === target && asIndex >= 1 && asIndex <= this.tabs.length) {
      return this.tabs[asIndex - 1]!;
    }
    throw new Error(`No session tab matching "${target}"`);
  }

  /**
   * Open a tab and focus it. Re-opening an already tabbed session focuses
   * that tab (and keeps its name) rather than creating a duplicate.
   */
  open(name: string, sessionId: string = randomUUID()): SessionTab {
    const existing = this.tabs.find((t) => t.sessionId === sessionId);
    if (existing) {
      this.activeId = existing.id;
      return { ...existing };
    }
    if (this.tabs.length >= this.maxTabs) {
      throw new Error(`Session tab limit reached (${this.maxTabs})`);
    }
    const tab: SessionTab = {
      id: this.nextId(),
      name: this.uniqueName(name),
      sessionId,
      createdAt: this.clock(),
    };
    this.tabs.push(tab);
    this.activeId = tab.id;
    return { ...tab };
  }

  /** Focus a tab by id, name, or 1-based position. */
  switchTo(target: string): SessionTab {
    const tab = this.resolve(target);
    this.activeId = tab.id;
    return { ...tab };
  }

  /**
   * Close a tab by id/name/index. Closing the active tab activates the
   * next tab, else the previous, else null. Returns the closed tab and
   * the newly active one.
   */
  close(target: string): { closed: SessionTab; active: SessionTab | null } {
    const tab = this.resolve(target);
    const index = this.tabs.indexOf(tab);
    this.tabs.splice(index, 1);
    const closed = { ...tab };
    if (this.activeId === tab.id) {
      const next = this.tabs[index] ?? this.tabs[index - 1] ?? null;
      this.activeId = next ? next.id : null;
    }
    return { closed, active: this.active() };
  }

  /** Rename a tab. Names stay unique across the set. */
  rename(target: string, name: string): SessionTab {
    const tab = this.resolve(target);
    const trimmed = name.trim();
    if (trimmed.length === 0) throw new Error("Tab name is empty");
    if (this.tabs.some((t) => t.id !== tab.id && t.name === trimmed)) {
      throw new Error(`Tab name "${trimmed}" is already in use`);
    }
    tab.name = trimmed;
    return { ...tab };
  }

  active(): SessionTab | null {
    if (!this.activeId) return null;
    const tab = this.tabs.find((t) => t.id === this.activeId);
    return tab ? { ...tab } : null;
  }

  list(): SessionTab[] {
    return this.tabs.map((t) => ({ ...t }));
  }

  get size(): number {
    return this.tabs.length;
  }

  serialize(): SessionTabsSnapshot {
    return {
      version: SNAPSHOT_VERSION,
      activeId: this.activeId,
      tabs: this.list(),
    };
  }

  /** Restore from a snapshot, dropping malformed entries. */
  static restore(
    snapshot: unknown,
    opts: SessionTabsOptions = {},
  ): SessionTabs {
    const parsed = parseSessionTabsSnapshot(snapshot);
    const tabs = new SessionTabs(opts);
    for (const tab of parsed.tabs) {
      if (tabs.tabs.some((t) => t.id === tab.id || t.sessionId === tab.sessionId)) {
        continue;
      }
      if (tabs.tabs.length >= tabs.maxTabs) break;
      tabs.tabs.push({ ...tab });
    }
    const active = parsed.activeId
      ? tabs.tabs.find((t) => t.id === parsed.activeId)
      : undefined;
    tabs.activeId = active?.id ?? tabs.tabs[0]?.id ?? null;
    return tabs;
  }
}

/** Validate an untrusted snapshot (e.g. JSON from disk). */
export function parseSessionTabsSnapshot(raw: unknown): SessionTabsSnapshot {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Session tabs snapshot must be an object");
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== SNAPSHOT_VERSION) {
    throw new Error(`Unsupported session tabs snapshot version: ${String(value.version)}`);
  }
  if (!Array.isArray(value.tabs)) {
    throw new Error("Session tabs snapshot is missing a tabs array");
  }
  const seenIds = new Set<string>();
  const seenSessions = new Set<string>();
  const tabs: SessionTab[] = [];
  for (const entry of value.tabs) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (
      typeof e.id !== "string" ||
      typeof e.name !== "string" ||
      typeof e.sessionId !== "string" ||
      typeof e.createdAt !== "number" ||
      e.id.length === 0 ||
      e.name.length === 0 ||
      e.sessionId.length === 0
    ) {
      continue;
    }
    if (seenIds.has(e.id) || seenSessions.has(e.sessionId)) continue;
    seenIds.add(e.id);
    seenSessions.add(e.sessionId);
    tabs.push({
      id: e.id,
      name: e.name,
      sessionId: e.sessionId,
      createdAt: e.createdAt,
    });
  }
  const activeId =
    typeof value.activeId === "string" && seenIds.has(value.activeId)
      ? value.activeId
      : null;
  return { version: SNAPSHOT_VERSION, activeId, tabs };
}

/** Persist the tab set atomically (write temp + rename). */
export async function saveSessionTabs(
  tabs: SessionTabs,
  path: string = sessionTabsPath(),
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(tabs.serialize(), null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

/** Load the persisted tab set; a missing/corrupt file yields empty tabs. */
export async function loadSessionTabs(
  path: string = sessionTabsPath(),
  opts: SessionTabsOptions = {},
): Promise<SessionTabs> {
  try {
    const text = await readFile(path, "utf8");
    return SessionTabs.restore(JSON.parse(text), opts);
  } catch {
    return new SessionTabs(opts);
  }
}

/** One-line tab strip for the status bar: `1 main  2 review*`. */
export function renderSessionTabs(tabs: SessionTabs): string {
  const active = tabs.active();
  return tabs
    .list()
    .map((tab, index) =>
      `${index + 1}:${tab.name}${tab.id === active?.id ? "*" : ""}`,
    )
    .join("  ");
}
