/**
 * Multi-window lifecycle (DESK-27).
 *
 * Owns the decision half of multiple windows: which windows exist, what each
 * one shows, which one is focused, what closing one means, and what a
 * relaunch should restore. The host half (creating/focusing/closing real
 * windows, dialogs, quitting) is the injected `WindowPlatform`; tests use a
 * fake and the web build uses the single-window adapter.
 *
 * Rules:
 *  - One target per window. `open` focuses the window already showing the
 *    Session/file instead of creating a duplicate.
 *  - A window with unsaved state closes only after the host's confirmation;
 *    a declined or failed confirmation keeps it open (fail closed).
 *  - Layout is persisted after every change. Missing, corrupt or
 *    foreign-version state restores a fresh session (see layoutSnapshot.ts).
 *  - Closing the last window quits or keeps the app per the setting; quitting
 *    is attempted through the platform and reported honestly when it fails.
 */

import {
  buildLayoutSnapshot,
  DEFAULT_LAST_WINDOW_BEHAVIOR,
  WINDOW_LAYOUT_KEY,
  type LastWindowBehavior,
} from "./layoutSnapshot";
import {
  MAX_WINDOWS,
  type CloseOutcome,
  type LayoutOptions,
  type ManagedWindow,
  type OpenResult,
  type RestoreReport,
  type WindowLayoutView,
} from "./lifecycleTypes";
import { restoreWindowLayout } from "./layoutRestore";
import type { WindowCapabilities, WindowPlatform } from "./platform";
import {
  normalizeWindowTarget,
  targetKey,
  windowTitleFor,
  type WindowTarget,
} from "./targets";
import { cascadeWindowState, nextWindowLabel } from "./windowPlacement";
import { normalizeWindowState } from "./windowState";
import type { DisplayInfo, StateStore, WindowState } from "./types";

/**
 * The lifecycle manager. Every mutating method awaits the first restore, so
 * a click that lands during startup still sees the persisted windows.
 */
export class WindowLifecycle {
  private windows: ManagedWindow[] = [];
  private activeLabel: string | null = null;
  private behavior: LastWindowBehavior;
  private displays: readonly DisplayInfo[] = [];
  private readonly capabilities: WindowCapabilities;
  private restored = false;
  private restoring: Promise<RestoreReport> | null = null;
  private report: RestoreReport | null = null;
  private view: WindowLayoutView | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly now: () => string;
  /** Opens are serialized: two clicks in the same tick must not both create
   * a window for the same target under the same generated label. */
  private opening: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly platform: WindowPlatform,
    private readonly store: StateStore,
    options: LayoutOptions = {},
  ) {
    this.behavior = options.defaultBehavior ?? DEFAULT_LAST_WINDOW_BEHAVIOR;
    this.now = options.now ?? (() => new Date().toISOString());
    this.capabilities = platform.capabilities();
  }

  /** Subscribe to view changes (React's useSyncExternalStore contract). */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  getView = (): WindowLayoutView => {
    if (!this.view) {
      this.view = {
        windows: this.windows.map((window) => ({ ...window })),
        activeLabel: this.activeLabel,
        behavior: this.behavior,
        multiWindow: this.capabilities.multiWindow,
        multiWindowReason: this.capabilities.reason,
        restored: this.restored,
      };
    }
    return this.view;
  };

  private touch(): void {
    this.view = null;
    for (const listener of this.listeners) listener();
  }

  private save(): void {
    if (!this.restored) return;
    const snapshot = buildLayoutSnapshot(
      this.windows,
      this.activeLabel,
      this.behavior,
      this.now(),
    );
    try {
      this.store.setItem(WINDOW_LAYOUT_KEY, JSON.stringify(snapshot));
    } catch {
      // Storage can be unavailable (private mode, quota). The session keeps
      // working in memory; failing the click would be worse.
    }
  }

  /** Restore exactly once; concurrent callers share the same promise. */
  async ensureRestored(): Promise<RestoreReport> {
    if (this.report) return this.report;
    if (!this.restoring) this.restoring = this.restoreNow();
    return this.restoring;
  }

  private async restoreNow(): Promise<RestoreReport> {
    const result = await restoreWindowLayout({
      store: this.store,
      platform: this.platform,
      fallbackBehavior: this.behavior,
      openWindow: (label, target, state) =>
        this.openOnHost(label, target, state),
    });
    this.displays = result.displays;
    this.windows = result.windows;
    this.activeLabel = result.activeLabel;
    this.behavior = result.behavior;
    this.report = result.report;
    this.restored = true;
    this.touch();
    return this.report;
  }

  private async openOnHost(
    label: string,
    target: WindowTarget,
    state: WindowState,
  ): Promise<boolean> {
    try {
      const outcome = await this.platform.openWindow({
        label,
        target,
        bounds: state.bounds,
        maximized: state.maximized,
        displayId: state.displayId,
        title: windowTitleFor(target),
      });
      return outcome.created;
    } catch {
      return false;
    }
  }

  private nextLabel(): string {
    return nextWindowLabel(this.windows.map((window) => window.label));
  }

  /** A new window is offset from the previous one but stays on screen. */
  private cascadeState(index: number): WindowState {
    return cascadeWindowState(this.displays, index);
  }

  /**
   * Show `target`, reusing a window that already shows it.
   *
   * On a single-window host the target replaces the one window's target and
   * the result is `degraded` (never a second window, never a silent lie).
   */
  open(target: WindowTarget): Promise<OpenResult> {
    const run = this.opening.then(
      () => this.openNow(target),
      () => this.openNow(target),
    );
    this.opening = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async openNow(target: WindowTarget): Promise<OpenResult> {
    await this.ensureRestored();
    const normalized = normalizeWindowTarget(target);
    if (!normalized || targetKey(normalized) === "") {
      return { kind: "invalid", reason: "A window needs a Session or file." };
    }
    const existing = this.windows.find(
      (window) => targetKey(window.target) === targetKey(normalized),
    );
    if (existing) {
      const focused = await this.focus(existing.label);
      return focused
        ? { kind: "focused", label: existing.label }
        : { kind: "failed", reason: "Could not focus the window." };
    }
    if (this.windows.length >= MAX_WINDOWS) {
      return {
        kind: "limit",
        reason: `At most ${MAX_WINDOWS} windows can be open.`,
      };
    }
    if (!this.capabilities.multiWindow) {
      const current = this.windows[0];
      if (!current) {
        const state = this.cascadeState(0);
        const label = this.nextLabel();
        if (!(await this.openOnHost(label, normalized, state))) {
          return {
            kind: "failed",
            reason:
              this.capabilities.reason ?? "This build cannot open windows.",
          };
        }
        this.windows.push({ label, target: normalized, state, unsaved: false });
        this.activeLabel = label;
        this.touch();
        this.save();
        return { kind: "opened", label };
      }
      current.target = normalized;
      current.unsaved = false;
      this.activeLabel = current.label;
      this.touch();
      this.save();
      return {
        kind: "degraded",
        label: current.label,
        reason: this.capabilities.reason ?? "This build has one window.",
      };
    }

    const state = this.cascadeState(this.windows.length);
    const label = this.nextLabel();
    if (!(await this.openOnHost(label, normalized, state))) {
      return {
        kind: "failed",
        reason: "The window host did not create a window.",
      };
    }
    this.windows.push({ label, target: normalized, state, unsaved: false });
    this.activeLabel = label;
    this.touch();
    this.save();
    return { kind: "opened", label };
  }

  /** Raise a window. On a single-window host this only records the active
   * window; the browser tab already has focus. A host that refuses leaves
   * the previous active window in place. */
  async focus(label: string): Promise<boolean> {
    await this.ensureRestored();
    const window = this.windows.find((candidate) => candidate.label === label);
    if (!window) return false;
    let raised = false;
    if (this.capabilities.multiWindow) {
      try {
        raised = await this.platform.focusWindow(label);
      } catch {
        raised = false;
      }
      if (!raised) return false;
    }
    this.activeLabel = label;
    this.touch();
    this.save();
    return true;
  }

  /** Record the current bounds/maximized/display after a host move/resize. */
  async updateWindowState(label: string, state: WindowState): Promise<boolean> {
    await this.ensureRestored();
    const window = this.windows.find((candidate) => candidate.label === label);
    if (!window) return false;
    window.state = normalizeWindowState(state, this.displays);
    this.touch();
    this.save();
    return true;
  }

  /** Record a target switch inside an existing window and persist it so the
   * next launch restores the last Session/file shown there. */
  async updateTarget(label: string, target: WindowTarget): Promise<boolean> {
    await this.ensureRestored();
    const window = this.windows.find((candidate) => candidate.label === label);
    if (!window) return false;
    const normalized = normalizeWindowTarget(target);
    if (!normalized) return false;
    window.target = normalized;
    this.touch();
    this.save();
    return true;
  }

  /** Mark a window's unsaved state; the next close asks before discarding. */
  async markUnsaved(label: string, unsaved: boolean): Promise<boolean> {
    await this.ensureRestored();
    const window = this.windows.find((candidate) => candidate.label === label);
    if (!window) return false;
    window.unsaved = unsaved;
    this.touch();
    return true;
  }

  /**
   * Close a window. Unsaved state asks the platform's confirmation first;
   * a declined confirmation (or a dialog that cannot answer) keeps it open.
   * Closing the last window applies the last-window setting.
   */
  async requestClose(
    label: string,
    options: { unsaved?: boolean } = {},
  ): Promise<CloseOutcome> {
    await this.ensureRestored();
    const window = this.windows.find((candidate) => candidate.label === label);
    if (!window) return { kind: "missing" };
    const unsaved = options.unsaved ?? window.unsaved;
    if (unsaved) {
      let discard = false;
      try {
        discard = await this.platform.confirmDiscard(
          `"${windowTitleFor(window.target)}" has unsaved changes. ` +
            "Close it anyway?",
          "Unsaved changes",
        );
      } catch {
        discard = false;
      }
      if (!discard) return { kind: "cancelled", reason: "unsaved" };
    }
    let closed = false;
    try {
      closed = await this.platform.closeWindow(label);
    } catch {
      closed = false;
    }
    if (!closed) {
      return {
        kind: "unsupported",
        reason:
          this.capabilities.reason ??
          "The window host could not close the window.",
      };
    }
    this.windows = this.windows.filter(
      (candidate) => candidate.label !== label,
    );
    if (this.activeLabel === label) {
      this.activeLabel = this.windows[this.windows.length - 1]?.label ?? null;
    }
    const remaining = this.windows.length;
    let quit = false;
    if (remaining === 0 && this.behavior === "quit") {
      try {
        await this.platform.quit();
        quit = true;
      } catch {
        quit = false;
      }
    }
    this.touch();
    this.save();
    return { kind: "closed", quit, remaining };
  }

  /** Persist the last-window setting. Applies to the *next* last close. */
  async setBehavior(behavior: LastWindowBehavior): Promise<LastWindowBehavior> {
    await this.ensureRestored();
    this.behavior = behavior;
    this.touch();
    this.save();
    return this.behavior;
  }
}

// The manager's public vocabulary lives in lifecycleTypes.ts; re-exported
// here so callers have one import site.
export { MAX_WINDOWS } from "./lifecycleTypes";
export type {
  CloseOutcome,
  LayoutOptions,
  ManagedWindow,
  OpenResult,
  RestoreReport,
  RestoreSource,
  WindowLayoutView,
} from "./lifecycleTypes";
