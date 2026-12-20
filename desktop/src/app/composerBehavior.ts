/**
 * Composer behavior preferences — per-machine, like appearance.
 *
 * One knob so far: what plain Enter does while a Turn is running. dsh ships
 * the same choice (`busyEnter: queue | steer`); Dirgha defaults to steer
 * because that has always been the desktop's behavior, so existing users
 * feel nothing. Cmd/Ctrl+Enter always performs the other behavior, which is
 * why this is a preference and not a mode: both verbs stay one keystroke
 * away.
 */

import { useCallback, useSyncExternalStore } from "react";

import {
  BUSY_ENTER_BEHAVIORS,
  settingDefault,
  type BusyEnterBehavior,
} from "./settings/schema";
import { readSettingGroup, writeSetting } from "./settings/store";

export type { BusyEnterBehavior };

export { BUSY_ENTER_BEHAVIORS };

export const BUSY_ENTER_DEFAULT: BusyEnterBehavior =
  settingDefault<BusyEnterBehavior>("composer.busyEnter");

interface ComposerBehaviorState {
  busyEnter: BusyEnterBehavior;
}

function read(): ComposerBehaviorState {
  try {
    // The schema validated this value on the way in and on the way out.
    return {
      busyEnter: readSettingGroup("composer")
        .busyEnter as BusyEnterBehavior,
    };
  } catch {
    // A preference must never block startup.
    return { busyEnter: BUSY_ENTER_DEFAULT };
  }
}

function write(state: ComposerBehaviorState): void {
  try {
    writeSetting("composer.busyEnter", state.busyEnter);
  } catch {
    // Quota or private mode: the session still honours the choice.
  }
}

// Module-level store shared by the settings row and the composer (the
// useAppearance pattern: two mount points, one source of truth).
let state: ComposerBehaviorState = read();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): ComposerBehaviorState {
  return state;
}

function commit(next: ComposerBehaviorState): void {
  state = next;
  write(state);
  for (const listener of listeners) listener();
}

export interface ComposerBehaviorController {
  busyEnter: BusyEnterBehavior;
  setBusyEnter(value: BusyEnterBehavior): void;
}

export function useComposerBehavior(): ComposerBehaviorController {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  const setBusyEnter = useCallback((value: BusyEnterBehavior) => {
    commit({ ...state, busyEnter: value });
  }, []);
  return { busyEnter: current.busyEnter, setBusyEnter };
}

/** Reset module state between tests. */
export function __resetComposerBehaviorForTests(): void {
  state = read();
  listeners.clear();
}
