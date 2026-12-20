/**
 * Persisted mid-session model switches.
 *
 * Switching a model between turns only changes which provider/model the next
 * turn uses; the transcript/context is untouched. We persist a `model_change`
 * entry so replay, `dirgha stats`, and `dirgha resume` know which model was
 * active without rewriting history.
 */

import type { Session, SessionEntry } from "./session.js";

export async function persistModelSwitch(
  session: Pick<Session, "append"> | null | undefined,
  from: string,
  to: string,
  ts: string = new Date().toISOString(),
): Promise<boolean> {
  if (!session) return false;
  if (!to || from === to) return false;
  await session.append({ type: "model_change", ts, from, to });
  return true;
}

/** Return the model from the latest persisted `model_change`, or fallback. */
export function lastModelFromEntries(
  entries: readonly SessionEntry[],
  fallback: string,
): string {
  let model = fallback;
  for (const entry of entries) {
    if (entry.type === "model_change" && entry.to) model = entry.to;
  }
  return model;
}

export async function lastSessionModel(
  session: Pick<Session, "replayAll">,
  fallback: string,
): Promise<string> {
  try {
    return lastModelFromEntries(await session.replayAll(), fallback);
  } catch {
    return fallback;
  }
}
