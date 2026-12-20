/**
 * Restore the persisted multi-window layout (DESK-27).
 *
 * Runs once per process: read the snapshot, ask the host for its displays,
 * reopen every saved window, and fall back to one fresh home window when the
 * snapshot is missing/corrupt or no saved window could be reopened. A
 * single-window host adopts its one window instead of trying to create
 * windows it does not own.
 */

import {
  DEFAULT_LAST_WINDOW_BEHAVIOR,
  parseLayoutSnapshot,
  WINDOW_LAYOUT_KEY,
} from "./layoutSnapshot";
import type { LastWindowBehavior } from "./layoutSnapshot";
import type { RestoreReport, RestoreSource, ManagedWindow } from "./lifecycleTypes";
import type { WindowPlatform } from "./platform";
import { HOME_TARGET, type WindowTarget } from "./targets";
import { cascadeWindowState } from "./windowPlacement";
import { defaultWindowState } from "./windowState";
import type { DisplayInfo, StateStore, WindowState } from "./types";

export interface LayoutRestoreInput {
  store: StateStore;
  platform: WindowPlatform;
  /** Reopen one window on the host; the manager owns this call. */
  openWindow(
    label: string,
    target: WindowTarget,
    state: WindowState,
  ): Promise<boolean>;
  /** Behavior to use when the snapshot does not carry a valid one. */
  fallbackBehavior?: LastWindowBehavior;
}

export interface LayoutRestoreResult {
  windows: ManagedWindow[];
  activeLabel: string | null;
  behavior: LastWindowBehavior;
  displays: readonly DisplayInfo[];
  report: RestoreReport;
}

async function loadDisplays(
  platform: WindowPlatform,
): Promise<readonly DisplayInfo[]> {
  try {
    return await platform.listDisplays();
  } catch {
    // No display information is recoverable: window-state normalization
    // falls back to the 1440x900 default rather than failing the launch.
    return [];
  }
}

export async function restoreWindowLayout(
  input: LayoutRestoreInput,
): Promise<LayoutRestoreResult> {
  let raw: string | null = null;
  try {
    raw = input.store.getItem(WINDOW_LAYOUT_KEY);
  } catch {
    raw = null;
  }
  const displays = await loadDisplays(input.platform);
  const parsed = parseLayoutSnapshot(raw, displays);
  const behavior =
    parsed?.behavior ?? input.fallbackBehavior ?? DEFAULT_LAST_WINDOW_BEHAVIOR;
  const base: RestoreSource = parsed
    ? "saved"
    : raw === null
      ? "missing"
      : "corrupt";

  if (!input.platform.capabilities().multiWindow) {
    const saved = parsed?.windows[0];
    const state = saved?.state ?? defaultWindowState(displays);
    return {
      windows: [
        {
          label: "main",
          target: saved?.target ?? HOME_TARGET,
          state,
          unsaved: false,
        },
      ],
      activeLabel: "main",
      behavior,
      displays,
      report: {
        source: parsed ? "single-window" : base,
        restored: 1,
        behavior,
      },
    };
  }

  const windows: ManagedWindow[] = [];
  if (parsed) {
    for (const window of parsed.windows) {
      if (
        await input.openWindow(window.label, window.target, window.state)
      ) {
        windows.push({ ...window, unsaved: false });
      }
    }
  }
  if (windows.length === 0) {
    const state = cascadeWindowState(displays, 0);
    const label = "win-1";
    if (await input.openWindow(label, HOME_TARGET, state)) {
      windows.push({ label, target: HOME_TARGET, state, unsaved: false });
    }
  }
  const activeLabel =
    parsed?.activeLabel &&
    windows.some((window) => window.label === parsed.activeLabel)
      ? parsed.activeLabel
      : (windows[0]?.label ?? null);
  return {
    windows,
    activeLabel,
    behavior,
    displays,
    report: { source: base, restored: windows.length, behavior },
  };
}
