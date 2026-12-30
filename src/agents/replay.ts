/**
 * Read-only replay of a completed background agent's durable session.
 *
 * This is session inspection, not continuation: no provider, tool executor or
 * new user turn is created, and no entries are appended. Persisted content is
 * filtered through the session read gate before it is returned.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createSessionStore,
  filterSessionEntriesForRead,
  type SessionEntry,
  type SessionStore,
} from "../context/session.js";
import { reportMemoryRetrievalDrop } from "../context/memory-content-guard.js";
import type { Message } from "../kernel/types.js";
import type { BackgroundAgentRecord } from "./background.js";

export type BackgroundReplayErrorCode =
  | "not-completed"
  | "session-not-recorded"
  | "session-not-found"
  | "empty-history"
  | "replay-failed";

export class BackgroundReplayError extends Error {
  constructor(
    readonly code: BackgroundReplayErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "BackgroundReplayError";
  }
}

export interface BackgroundAgentReplay {
  operation: "replay";
  newTurn: false;
  sessionId: string;
  entries: SessionEntry[];
  messages: Message[];
  filtered: {
    dropped: number;
    rules: string[];
  };
}

export interface BackgroundReplayOptions {
  sessions?: SessionStore;
}

/** Open and gate the exact session recorded for a completed run. */
export async function replayBackgroundAgent(
  record: BackgroundAgentRecord,
  opts: BackgroundReplayOptions = {},
): Promise<BackgroundAgentReplay> {
  if (record.state !== "completed") {
    throw new BackgroundReplayError(
      "not-completed",
      `Agent run ${record.id} is ${record.state}; only completed runs can be replayed.`,
    );
  }
  const sessionId = record.sessionId?.trim();
  if (!sessionId) {
    throw new BackgroundReplayError(
      "session-not-recorded",
      `Agent run ${record.id} has no durable session id; refusing to start a new session.`,
    );
  }

  const sessions = opts.sessions ?? createSessionStore();
  let session;
  try {
    session = await sessions.open(sessionId);
  } catch (error) {
    throw new BackgroundReplayError(
      "replay-failed",
      `Could not open session ${sessionId} for agent run ${record.id}.`,
      error,
    );
  }
  if (!session) {
    throw new BackgroundReplayError(
      "session-not-found",
      `Durable session ${sessionId} for agent run ${record.id} was not found; refusing to start a new session.`,
    );
  }

  try {
    // This reader gates its own output, the sanctioned use of the raw entry
    // stream. Keeping the filter result makes withheld/tainted items explicit
    // to JSON callers instead of silently presenting a partial replay.
    const rawEntries = await session.replayAllTrusted();
    const filtered = filterSessionEntriesForRead(rawEntries);
    if (filtered.dropped > 0) {
      reportMemoryRetrievalDrop("background agent replay", filtered.dropped, filtered.rules);
    }
    const messages = filtered.kept
      .filter((entry): entry is Extract<SessionEntry, { type: "message" }> => entry.type === "message")
      .map((entry) => entry.message);
    if (messages.length === 0) {
      throw new BackgroundReplayError(
        "empty-history",
        `Durable session ${sessionId} for agent run ${record.id} has no replayable history.`,
      );
    }
    return {
      operation: "replay",
      newTurn: false,
      sessionId,
      entries: filtered.kept,
      messages,
      filtered: { dropped: filtered.dropped, rules: [...filtered.rules] },
    };
  } catch (error) {
    if (error instanceof BackgroundReplayError) throw error;
    throw new BackgroundReplayError(
      "replay-failed",
      `Could not replay durable session ${sessionId} for agent run ${record.id}.`,
      error,
    );
  } finally {
    session.close();
  }
}
