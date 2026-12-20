/**
 * Event → inbox entry mapping for run outcomes (finished / failed).
 *
 * Pure and fail-closed: only the turn/run id, session id, sanitized error code
 * and an optional repo-relative artifact path enter the entry. Prompts,
 * messages, thread titles and raw error messages never do.
 */

import type { Event } from "../../../generated/app-server";
import type { NotificationEntry } from "../notificationCenter.logic";
import { isCategoryEnabled, type NotificationPrefs } from "../prefs";
import type { NotificationTarget } from "../types";

/** The minimum artifact context needed to deep-link to a run's output file. */
export interface ArtifactFileTarget {
  threadId?: string | null;
  turnId?: string | null;
  storagePath?: string | null;
}

export interface InboxSignalContext {
  prefs: NotificationPrefs;
  now: number;
  artifacts?: readonly ArtifactFileTarget[];
}

export interface RunOutcomeSignal {
  turnId: string;
  threadId: string;
  status: "completed" | "failed";
  errorCode?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Stable id: one inbox entry per turn/run outcome. */
export function runOutcomeEntryId(turnId: string): string {
  return `run:${turnId}`;
}

/**
 * Error codes are short machine tokens. Anything with whitespace, slashes,
 * quotes or an excessive length fails closed to a generic code so a raw error
 * body or credential can never be echoed into the inbox.
 */
export function sanitizeRunErrorCode(value: unknown): string {
  if (typeof value !== "string") return "UNKNOWN_ERROR";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return "UNKNOWN_ERROR";
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(trimmed)) return "UNKNOWN_ERROR";
  return trimmed;
}

/** Decode an event's turn payload into the small outcome signal we need. */
export function runOutcomeFromEvent(event: Event): RunOutcomeSignal | null {
  if (event.type !== "turn.completed" && event.type !== "turn.failed") {
    return null;
  }
  const payload = isRecord(event.payload) ? event.payload : {};
  const raw = isRecord(payload.turn) ? payload.turn : null;
  if (!raw) return null;
  const turnId = nonEmpty(raw.id) ?? nonEmpty(event.turnId);
  const threadId = nonEmpty(raw.threadId) ?? nonEmpty(event.threadId);
  if (!turnId || !threadId) return null;
  const status = raw.status;
  const outcome =
    status === "failed" || event.type === "turn.failed"
      ? "failed"
      : status === "completed"
        ? "completed"
        : null;
  if (!outcome) return null;
  return {
    turnId,
    threadId,
    status: outcome,
    errorCode: raw.errorCode,
  };
}

/** Repo-relative paths only; absolute paths, URLs and traversal fail closed. */
export function safeRelativeArtifactPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.length > 512 || trimmed.includes("\0")) return undefined;
  if (trimmed.includes("://") || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    return undefined;
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return undefined;
  }
  return segments.join("/");
}

function artifactPathForRun(
  signal: RunOutcomeSignal,
  artifacts: readonly ArtifactFileTarget[] | undefined,
): string | undefined {
  if (!artifacts) return undefined;
  for (const artifact of artifacts) {
    if (artifact.turnId !== signal.turnId) continue;
    if (artifact.threadId && artifact.threadId !== signal.threadId) continue;
    const path = safeRelativeArtifactPath(artifact.storagePath);
    if (path) return path;
  }
  return undefined;
}

/** Map a terminal turn outcome to an inbox entry, or null when suppressed. */
export function runOutcomeEntry(
  signal: RunOutcomeSignal,
  context: InboxSignalContext,
): NotificationEntry | null {
  const category = signal.status === "failed" ? "error" : "runFinished";
  if (!isCategoryEnabled(context.prefs, category)) return null;
  const target: NotificationTarget = {
    threadId: signal.threadId,
    turnId: signal.turnId,
  };
  const filePath = artifactPathForRun(signal, context.artifacts);
  if (filePath) target.filePath = filePath;
  if (signal.status === "failed") {
    const code = sanitizeRunErrorCode(signal.errorCode);
    return {
      id: runOutcomeEntryId(signal.turnId),
      category,
      title: "Run failed",
      body: `The run failed with code ${code}.`,
      target,
      createdAt: context.now,
      read: false,
    };
  }
  return {
    id: runOutcomeEntryId(signal.turnId),
    category,
    title: "Run finished",
    body: "The run finished successfully.",
    target,
    createdAt: context.now,
    read: false,
  };
}

/** Map a runtime event to an inbox entry, or null when it is not a run outcome. */
export function eventToInboxEntry(
  event: Event,
  context: InboxSignalContext,
): NotificationEntry | null {
  const signal = runOutcomeFromEvent(event);
  if (!signal) return null;
  return runOutcomeEntry(signal, context);
}
