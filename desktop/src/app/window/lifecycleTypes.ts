/**
 * Public vocabulary of the multi-window lifecycle (DESK-27).
 *
 * Kept apart from the manager so UI and tests can speak in these types
 * without importing the implementation.
 */

import type { LastWindowBehavior } from "./layoutSnapshot";
import type { WindowTarget } from "./targets";
import type { WindowState } from "./types";

/** A hard ceiling keeps a runaway "open in new window" from exhausting the
 * host; the manager refuses rather than failing silently. */
export const MAX_WINDOWS = 12;

export interface ManagedWindow {
  label: string;
  target: WindowTarget;
  state: WindowState;
  /** Unsaved editor/agent state reported by the view. Never persisted. */
  unsaved: boolean;
}

export interface WindowLayoutView {
  windows: readonly ManagedWindow[];
  activeLabel: string | null;
  behavior: LastWindowBehavior;
  multiWindow: boolean;
  multiWindowReason: string | null;
  restored: boolean;
}

export type OpenResult =
  | { kind: "focused"; label: string }
  | { kind: "opened"; label: string }
  /** The host has one window: the target replaced that window's target. */
  | { kind: "degraded"; label: string; reason: string }
  | { kind: "limit"; reason: string }
  | { kind: "invalid"; reason: string }
  | { kind: "failed"; reason: string };

export type CloseOutcome =
  | { kind: "closed"; quit: boolean; remaining: number }
  | { kind: "cancelled"; reason: "unsaved" }
  | { kind: "missing" }
  | { kind: "unsupported"; reason: string };

export type RestoreSource = "saved" | "missing" | "corrupt" | "single-window";

export interface RestoreReport {
  source: RestoreSource;
  restored: number;
  behavior: LastWindowBehavior;
}

export interface LayoutOptions {
  now?: () => string;
  defaultBehavior?: LastWindowBehavior;
}
