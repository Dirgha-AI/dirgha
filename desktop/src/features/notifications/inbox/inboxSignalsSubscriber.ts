/**
 * Small subscriber that feeds live shell events into the existing inbox
 * store through the notification controller.
 *
 * It is not a second source of truth: the controller reducer owns entries,
 * the bounded store owns persistence, and this module only dedupes outcome
 * ids (bounded, FIFO) and asks the pure mapper for an entry.
 */

import type { Event } from "../../../generated/app-server";
import type { NotificationEntry } from "../notificationCenter.logic";
import type { NotificationPrefs } from "../prefs";
import {
  eventToInboxEntry,
  runOutcomeEntryId,
  runOutcomeFromEvent,
  type ArtifactFileTarget,
} from "./inboxSignals";

/** Remember enough recent outcome ids to ignore repeat deliveries. */
export const MAX_INBOX_SIGNAL_DEDUPE = 200;

export interface InboxSignalSubscriberOptions {
  record(entry: NotificationEntry): void;
  loadPrefs(): NotificationPrefs;
  now(): number;
  /** Latest known artifacts from the shell state, if any. */
  artifacts?(): readonly ArtifactFileTarget[];
}

export interface InboxSignalSubscriber {
  handleEvent(event: Event): NotificationEntry | null;
  seenCount(): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rememberBounded<T>(map: Map<string, T>, key: string, value: T, limit: number) {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.delete(key);
  map.set(key, value);
}

function artifactFromEvent(event: Event): { turnId: string; target: ArtifactFileTarget } | null {
  if (event.type !== "artifact.created") return null;
  const payload = isRecord(event.payload) ? event.payload : {};
  const raw = isRecord(payload.artifact) ? payload.artifact : null;
  if (!raw) return null;
  const turnId = typeof raw.turnId === "string" ? raw.turnId.trim() : "";
  if (!turnId) return null;
  return {
    turnId,
    target: {
      threadId: typeof raw.threadId === "string" ? raw.threadId : event.threadId,
      turnId,
      storagePath: typeof raw.storagePath === "string" ? raw.storagePath : null,
    },
  };
}

export function createInboxSignalSubscriber(
  options: InboxSignalSubscriberOptions,
): InboxSignalSubscriber {
  const seen = new Set<string>();
  const artifacts = new Map<string, ArtifactFileTarget>();

  const contextArtifacts = (): ArtifactFileTarget[] => [
    ...(options.artifacts?.() ?? []),
    ...artifacts.values(),
  ];

  return {
    handleEvent(event: Event): NotificationEntry | null {
      const artifact = artifactFromEvent(event);
      if (artifact) {
        rememberBounded(
          artifacts,
          artifact.turnId,
          artifact.target,
          MAX_INBOX_SIGNAL_DEDUPE,
        );
        return null;
      }
      const signal = runOutcomeFromEvent(event);
      if (!signal) return null;
      const id = runOutcomeEntryId(signal.turnId);
      if (seen.has(id)) return null;
      const entry = eventToInboxEntry(event, {
        prefs: options.loadPrefs(),
        now: options.now(),
        artifacts: contextArtifacts(),
      });
      if (!entry || seen.has(entry.id)) return null;
      if (seen.size >= MAX_INBOX_SIGNAL_DEDUPE) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.add(entry.id);
      try {
        options.record(entry);
      } catch {
        // A notification is a courtesy and must never break the event stream.
      }
      return entry;
    },
    seenCount(): number {
      return seen.size;
    },
  };
}

/** Wire a subscriber to the controller's event source; returns the cleanup. */
export function subscribeToInboxSignals(
  subscribe: (listener: (event: Event) => void) => () => void,
  subscriber: InboxSignalSubscriber,
): () => void {
  return subscribe((event) => {
    try {
      subscriber.handleEvent(event);
    } catch {
      // Fail closed: a mapping error never interrupts session state updates.
    }
  });
}
