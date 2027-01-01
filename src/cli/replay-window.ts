/**
 * Replay window for `dirgha resume`: how much saved history is replayed
 * into a continued turn. Default is the whole history; `--no-replay`
 * starts from the new prompt alone and `--replay-limit N` keeps the last N
 * saved messages.
 */

export interface ReplayWindowOptions {
  /** Drop all saved history and continue from the new prompt only. */
  noReplay?: boolean;
  /** Keep at most the last N saved messages. */
  limit?: number;
}

export function applyReplayWindow<T>(
  history: readonly T[],
  options: ReplayWindowOptions = {},
): T[] {
  if (options.noReplay) return [];
  const limit = options.limit;
  if (limit === undefined) return [...history];
  if (!Number.isInteger(limit) || limit <= 0) return [];
  return history.slice(-limit);
}
