/**
 * Headless session continuity for `dirgha run` and `dirgha resume`:
 * `--continue` picks the most recently updated saved session,
 * `--session <id>` names one, and `--fork` starts a new session seeded with
 * the chosen session's history instead of appending to it.
 */

import { randomUUID } from "node:crypto";
import type { Message } from "../kernel/types.js";
import { createSessionStore, type SessionStore } from "../context/session.js";

export interface ContinuityFlags {
  continue?: boolean;
  session?: string;
  fork?: boolean;
}

export type ContinuityResult =
  | { ok: true; sessionId: string; history: Message[]; forkedFrom?: string }
  | { ok: false; error: string };

export function continuityRequested(flags: ContinuityFlags): boolean {
  return Boolean(flags.continue || flags.session || flags.fork);
}

export function continuityFlagError(flags: ContinuityFlags): string | undefined {
  if (flags.continue && flags.session) {
    return "use either --continue or --session <id>, not both";
  }
  if (flags.fork && !flags.continue && !flags.session) {
    return "--fork needs a starting session: pass --continue or --session <id>";
  }
  return undefined;
}

export interface ReplayFlags {
  /** --no-replay: send none of the earlier history to the model. */
  noReplay?: boolean;
  /** --replay-limit <n>: send only the last n earlier messages. */
  replayLimit?: number;
}

/** Validate --replay-limit (a positive integer); undefined when it is valid. */
export function replayFlagError(
  flags: { replayLimit?: string | boolean | number },
): string | undefined {
  if (flags.replayLimit === undefined && flags.replayLimit !== false) return undefined;
  const text = String(flags.replayLimit ?? "");
  if (!/^[1-9]\d*$/.test(text)) return "--replay-limit must be a positive integer";
  return undefined;
}

export function parseReplayLimit(value: string | boolean | undefined): number | undefined {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return undefined;
  return Number.parseInt(value, 10);
}

/**
 * The earlier session messages replayed to the model for a continued run:
 * none with --no-replay, the last n with --replay-limit, otherwise all.
 */
export function replayWindow(history: readonly Message[], flags: ReplayFlags): Message[] {
  if (flags.noReplay) return [];
  const limit = flags.replayLimit;
  if (limit !== undefined && limit >= 0 && limit < history.length) {
    return history.slice(history.length - limit);
  }
  return [...history];
}

export async function resolveContinuity(
  flags: ContinuityFlags,
  store: SessionStore = createSessionStore(),
): Promise<ContinuityResult> {
  const sourceId = flags.session ?? (await store.listSummaries(1))[0]?.id;
  if (!sourceId) return { ok: false, error: "no saved session to continue" };
  const source = await store.open(sourceId);
  if (!source) return { ok: false, error: `session ${sourceId} not found` };
  const history = await source.messages();
  if (history.length === 0) return { ok: false, error: `session ${sourceId} is empty` };
  if (!flags.fork) return { ok: true, sessionId: sourceId, history };

  const forkedId = `${sourceId}-fork-${randomUUID().slice(0, 8)}`;
  const target = await store.create(forkedId);
  const ts = new Date().toISOString();
  for (const message of history) await target.append({ type: "message", ts, message });
  return { ok: true, sessionId: forkedId, history, forkedFrom: sourceId };
}
