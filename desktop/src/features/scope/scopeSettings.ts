/**
 * Scope settings store: the selection remembered per workspace.
 *
 * Mirrors the rest of the desktop's machine-local settings (appearance,
 * transcript mode, control-plane connection): one JSON entry in the webview's
 * local storage. Reads and writes are total — unreadable storage is "nothing
 * remembered yet", never an error the shell fails on.
 */

import {
  EMPTY_SELECTION,
  scopeWorkspaceKey,
  type ScopeSelection,
} from "./scopeContract";

export const SCOPE_SETTINGS_KEY = "dirgha.desktop.scope.v1";

/** The slice of `Storage` this store needs, so tests can use a memory one. */
export interface ScopeSettingsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SavedScope {
  organizationId: string | null;
  projectId: string | null;
}

interface ScopeSettingsFile {
  version: 1;
  byWorkspace: Record<string, SavedScope>;
}

/** Bound the entry count so a long-lived install cannot grow storage without
 * limit; the newest workspace keys win. */
const MAX_WORKSPACES = 50;

export function memoryScopeStorage(): ScopeSettingsStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

function defaultStorage(): ScopeSettingsStorage | null {
  if (typeof window === "undefined" || !window.localStorage) return null;
  return window.localStorage;
}

function sanitizeSaved(raw: unknown): SavedScope | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const organizationId =
    typeof record.organizationId === "string" && record.organizationId.trim()
      ? record.organizationId.trim()
      : null;
  const projectId =
    typeof record.projectId === "string" && record.projectId.trim()
      ? record.projectId.trim()
      : null;
  if (!organizationId && !projectId) return null;
  return { organizationId, projectId };
}

export function readScopeSettings(
  storage: ScopeSettingsStorage | null = defaultStorage(),
): ScopeSettingsFile {
  const empty: ScopeSettingsFile = { version: 1, byWorkspace: {} };
  if (!storage) return empty;
  try {
    const stored = storage.getItem(SCOPE_SETTINGS_KEY);
    if (!stored) return empty;
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== "object" || parsed === null) return empty;
    const record = parsed as Record<string, unknown>;
    if (typeof record.byWorkspace !== "object" || record.byWorkspace === null) {
      return empty;
    }
    const byWorkspace: Record<string, SavedScope> = {};
    for (const [key, value] of Object.entries(
      record.byWorkspace as Record<string, unknown>,
    )) {
      const saved = sanitizeSaved(value);
      if (key && saved) byWorkspace[key] = saved;
    }
    return { version: 1, byWorkspace };
  } catch {
    return empty;
  }
}

function writeScopeSettings(
  settings: ScopeSettingsFile,
  storage: ScopeSettingsStorage | null,
): void {
  if (!storage) return;
  try {
    storage.setItem(SCOPE_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // A webview with storage disabled still works for this session.
  }
}

/** What was remembered for a workspace, or null. */
export function savedScopeFor(
  workspaceId: string | null,
  storage: ScopeSettingsStorage | null = defaultStorage(),
): SavedScope | null {
  const key = scopeWorkspaceKey(workspaceId);
  return readScopeSettings(storage).byWorkspace[key] ?? null;
}

/**
 * Remember the organization and project for one workspace. The workspace id
 * itself is the key, so the stored file stays a flat map rather than a nested
 * tree that would have to be migrated later.
 */
export function saveScopeFor(
  workspaceId: string | null,
  selection: ScopeSelection,
  storage: ScopeSettingsStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  const key = scopeWorkspaceKey(workspaceId);
  const saved: SavedScope = {
    organizationId: selection.organizationId,
    projectId: selection.projectId,
  };
  if (!saved.organizationId && !saved.projectId) return;
  const current = readScopeSettings(storage).byWorkspace;
  const next: Record<string, SavedScope> = { ...current, [key]: saved };
  const keys = Object.keys(next);
  if (keys.length > MAX_WORKSPACES) {
    for (const stale of keys.slice(0, keys.length - MAX_WORKSPACES)) {
      delete next[stale];
    }
  }
  writeScopeSettings({ version: 1, byWorkspace: next }, storage);
}

/** Forget one workspace's entry (used when a workspace is no longer visible). */
export function forgetScopeFor(
  workspaceId: string | null,
  storage: ScopeSettingsStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  const key = scopeWorkspaceKey(workspaceId);
  const current = readScopeSettings(storage).byWorkspace;
  if (!(key in current)) return;
  const next = { ...current };
  delete next[key];
  writeScopeSettings({ version: 1, byWorkspace: next }, storage);
}

/** The selection a workspace starts from, with only fields it can vouch for. */
export function selectionFromSaved(
  saved: SavedScope | null,
  workspaceId: string | null,
): ScopeSelection {
  if (!saved) return { ...EMPTY_SELECTION, workspaceId };
  return {
    organizationId: saved.organizationId,
    projectId: saved.projectId,
    workspaceId,
  };
}
