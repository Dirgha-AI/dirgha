/** Completed background inspection only; never a new turn. Apache-2.0. */
import { createSessionStore, type ReadonlySessionReplay, type SessionStore } from "../context/session.js";
import { reportMemoryRetrievalDrop } from "../context/memory-content-guard.js";
import {
  publicBackgroundAgentMetadata,
  readBackgroundAgentMetadata,
  type BackgroundAgentRecord,
  type PublicBackgroundMetadata,
} from "./background.js";

export const BACKGROUND_REPLAY_TAIL = 200;
export const BACKGROUND_REPLAY_MAX_BYTES = 1024 * 1024;
export type BackgroundReplayErrorCode = "not-completed" | "session-not-recorded" | "session-not-found" | "empty-history" | "poisoned-metadata" | "invalid-metadata" | "replay-failed";
export class BackgroundReplayError extends Error {
  constructor(public readonly code: BackgroundReplayErrorCode, message: string, public readonly cause?: unknown) {
    super(message); this.name = "BackgroundReplayError";
  }
}
export interface BackgroundReplayRun extends Omit<PublicBackgroundMetadata, "state"> { state: "completed" }
export interface BackgroundAgentReplay extends ReadonlySessionReplay {
  operation: "replay";
  newTurn: false;
  run: BackgroundReplayRun;
}

/** All preparation is inside the typed error boundary, before session access. */
export async function replayBackgroundAgent(
  record: BackgroundAgentRecord,
  opts: { sessions?: SessionStore } = {},
): Promise<BackgroundAgentReplay> {
  let prepared: { safe: BackgroundReplayRun; sessionId: string };
  try {
    if (record.state !== "completed") throw new BackgroundReplayError("not-completed", "Only completed runs are replayable.");
    const read = readBackgroundAgentMetadata(record);
    if (read.kind !== "ok") {
      if (read.kind === "poisoned") reportMemoryRetrievalDrop("background agent run metadata", 1, read.rules);
      const message = read.kind === "poisoned"
        ? "Agent run has poisoned persisted metadata; refusing replay."
        : "Agent run has invalid lifecycle metadata; refusing replay.";
      throw new BackgroundReplayError(read.kind === "poisoned" ? "poisoned-metadata" : "invalid-metadata", message);
    }
    const sessionId = record.sessionId?.trim();
    if (!sessionId) throw new BackgroundReplayError("session-not-recorded", "Agent run has no durable session id; refusing a new session.");
    const projected = publicBackgroundAgentMetadata(read.metadata, true);
    prepared = { safe: { ...projected, state: "completed" }, sessionId };
  } catch (error) {
    if (error instanceof BackgroundReplayError) throw error;
    throw new BackgroundReplayError("invalid-metadata", "Agent run has invalid lifecycle metadata; refusing replay.", error);
  }
  try {
    const sessions = opts.sessions ?? createSessionStore();
    const replay = await sessions.replaySession(prepared.sessionId, {
      tail: BACKGROUND_REPLAY_TAIL, maxBytes: BACKGROUND_REPLAY_MAX_BYTES,
    });
    if (!replay) throw new BackgroundReplayError("session-not-found", "Durable session was not found; refusing a new session.");
    if (replay.messages.length === 0) throw new BackgroundReplayError("empty-history", "No gated replayable messages remain in the bounded window.");
    return { operation: "replay", newTurn: false, run: prepared.safe, ...replay };
  } catch (error) {
    if (error instanceof BackgroundReplayError) throw error;
    throw new BackgroundReplayError("replay-failed", "Bounded session replay failed; no new session was started.", error);
  }
}
