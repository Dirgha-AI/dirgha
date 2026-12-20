/**
 * Shell hook: subscribe to the workspace controller's live event stream and
 * record finished/failed run outcomes into the existing notification center.
 *
 * Preferences are read per event so an opt-out takes effect immediately, and
 * quiet hours do not hide inbox entries (they only gate OS alerts).
 */

import { useEffect, useRef } from "react";

import type { Event } from "../../../generated/app-server";
import type { NotificationEntry } from "../notificationCenter.logic";
import { loadNotificationPrefs } from "../prefs";
import {
  createInboxSignalSubscriber,
  subscribeToInboxSignals,
} from "./inboxSignalsSubscriber";
import type { ArtifactFileTarget } from "./inboxSignals";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export interface InboxRunSignalsOptions {
  subscribe(listener: (event: Event) => void): () => void;
  record(entry: NotificationEntry): void;
  artifacts?: readonly ArtifactFileTarget[];
  /** Defaults to localStorage; null disables preference reads (defaults on). */
  storage?: StorageLike | null;
  now?(): number;
}

export function useInboxRunSignals(options: InboxRunSignalsOptions): void {
  const storage =
    options.storage === undefined ? browserStorage() : options.storage;
  const recordRef = useRef(options.record);
  recordRef.current = options.record;
  const storageRef = useRef(storage);
  storageRef.current = storage;
  const nowRef = useRef(options.now);
  nowRef.current = options.now;
  const artifactsRef = useRef(options.artifacts);
  artifactsRef.current = options.artifacts;
  const { subscribe } = options;

  useEffect(() => {
    const subscriber = createInboxSignalSubscriber({
      record: (entry) => recordRef.current(entry),
      loadPrefs: () => loadNotificationPrefs(storageRef.current),
      now: () => (nowRef.current ? nowRef.current() : Date.now()),
      artifacts: () => artifactsRef.current ?? [],
    });
    return subscribeToInboxSignals(subscribe, subscriber);
  }, [subscribe]);
}
