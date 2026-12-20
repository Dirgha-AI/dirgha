/**
 * Hydrate a window shell from its persisted target (DESK-27 follow-up).
 *
 * A newly opened Tauri window loads the same app bundle as the main window;
 * the layout snapshot already records what each labelled window was showing.
 * This module reads only that label's target at launch and updates it when
 * the user switches Session/file inside the window, without disturbing other
 * windows' geometry (recentring stays in `windowState.ts`).
 */

import {
  buildLayoutSnapshot,
  DEFAULT_LAST_WINDOW_BEHAVIOR,
  LAYOUT_VERSION,
  parseLayoutSnapshot,
  WINDOW_LAYOUT_KEY,
} from "./layoutSnapshot";
import type { WindowPlatform } from "./platform";
import {
  HOME_TARGET,
  normalizeWindowTarget,
  parseWindowTarget,
  type WindowTarget,
} from "./targets";
import type { StateStore, WindowState } from "./types";
import { defaultWindowState } from "./windowState";

export type TargetHydrationSource =
  | "saved"
  | "missing"
  | "corrupt"
  | "unknown-window";

export interface TargetHydration {
  label: string;
  target: WindowTarget;
  source: TargetHydrationSource;
  savedAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read one window's target from a raw snapshot. Strict: corrupt, foreign or
 * duplicate-label snapshots fall back to home instead of half-reading. */
export function persistedTargetForLabel(
  raw: string | null,
  label: string,
): TargetHydration {
  if (raw === null) {
    return { label, target: HOME_TARGET, source: "missing", savedAt: null };
  }
  const parsed = parseLayoutSnapshot(raw, []);
  if (!parsed) {
    return { label, target: HOME_TARGET, source: "corrupt", savedAt: null };
  }
  const window = parsed.windows.find((candidate) => candidate.label === label);
  if (!window) {
    return {
      label,
      target: HOME_TARGET,
      source: "unknown-window",
      savedAt: parsed.savedAt || null,
    };
  }
  return {
    label,
    target: window.target,
    source: "saved",
    savedAt: parsed.savedAt || null,
  };
}

function validatedSnapshot(
  raw: string | null,
): { value: Record<string, unknown>; windows: Array<Record<string, unknown>> } | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    value.version !== LAYOUT_VERSION ||
    !Array.isArray(value.windows)
  ) {
    return null;
  }
  const labels = new Set<string>();
  const windows: Array<Record<string, unknown>> = [];
  for (const candidate of value.windows) {
    if (
      !isRecord(candidate) ||
      typeof candidate.label !== "string" ||
      candidate.label.length === 0 ||
      labels.has(candidate.label) ||
      !isRecord(candidate.state) ||
      !parseWindowTarget(candidate.target)
    ) {
      return null;
    }
    labels.add(candidate.label);
    windows.push(candidate);
  }
  return { value, windows };
}

export interface UpdateSnapshotTargetOptions {
  /** State for a label that was not in the snapshot yet. */
  state?: WindowState;
  now?: () => string;
}

/** Return the snapshot JSON with `label`'s target updated, preserving the
 * other windows and their geometry byte-for-byte in meaning. A missing or
 * invalid snapshot becomes a fresh one-window snapshot for `label`. Null
 * when the target itself is empty/invalid (fail closed). */
export function updateSnapshotTarget(
  raw: string | null,
  label: string,
  target: WindowTarget,
  options: UpdateSnapshotTargetOptions = {},
): string | null {
  const cleanLabel = label.trim();
  if (cleanLabel.length === 0) return null;
  const normalized = normalizeWindowTarget(target);
  if (!normalized) return null;
  const now = options.now ?? (() => new Date().toISOString());
  const snapshot = validatedSnapshot(raw);
  if (!snapshot) {
    return JSON.stringify(
      buildLayoutSnapshot(
        [
          {
            label: cleanLabel,
            target: normalized,
            state: options.state ?? defaultWindowState([]),
          },
        ],
        cleanLabel,
        DEFAULT_LAST_WINDOW_BEHAVIOR,
        now(),
      ),
    );
  }
  let found = false;
  const windows = snapshot.windows.map((window) => {
    if (window.label !== cleanLabel) return window;
    found = true;
    return { ...window, target: normalized };
  });
  if (!found) {
    windows.push({
      label: cleanLabel,
      target: normalized,
      state: options.state ?? defaultWindowState([]),
    });
  }
  return JSON.stringify({
    ...snapshot.value,
    windows,
    activeLabel: cleanLabel,
    savedAt: now(),
  });
}

function readRaw(store: StateStore): string | null {
  try {
    return store.getItem(WINDOW_LAYOUT_KEY);
  } catch {
    return null;
  }
}

/** Read the persisted target for one window label. Never throws. */
export function readWindowTarget(
  store: StateStore,
  label: string,
): TargetHydration {
  const clean = label.trim() || "main";
  return persistedTargetForLabel(readRaw(store), clean);
}

/** Resolve the current window label and hydrate its persisted target. */
export async function hydrateWindowTarget(
  store: StateStore,
  platform: WindowPlatform,
  labelOverride?: string | null,
): Promise<TargetHydration> {
  let label = labelOverride?.trim() || null;
  if (!label) {
    try {
      label = (await platform.currentWindowLabel?.())?.trim() || null;
    } catch {
      label = null;
    }
  }
  if (!label) label = "main";
  return readWindowTarget(store, label);
}

/** Persist one window's target. False when storage or the target is invalid;
 * a failed write never throws into a click handler. */
export function persistWindowTarget(
  store: StateStore,
  label: string,
  target: WindowTarget,
  options: UpdateSnapshotTargetOptions = {},
): boolean {
  const raw = readRaw(store);
  const next = updateSnapshotTarget(raw, label, target, options);
  if (next === null) return false;
  try {
    store.setItem(WINDOW_LAYOUT_KEY, next);
    return true;
  } catch {
    return false;
  }
}
