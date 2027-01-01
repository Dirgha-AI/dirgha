// SPDX-License-Identifier: Apache-2.0
/** Stop an entire headless run, including provider and tool calls. Never race
 * away from the underlying work: callers must still finish their cleanup. */
import type { RunStopReason } from "./run-stream.js";

export interface RunStopController {
  readonly signal: AbortSignal;
  readonly reason: () => RunStopReason | undefined;
  readonly check: () => void;
  readonly close: () => void;
}

export interface RunStopOptions {
  signal?: AbortSignal;
  maxWallClockMs?: number;
  wait?: (ms: number) => Promise<void>;
}

/** Node clamps larger timeouts to one millisecond, so reject rather than
 * silently changing an explicitly requested run budget. */
export const MAX_RUN_WALL_CLOCK_MS = 2_147_483_647;

export function parseRunMaxWallClockMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  const parsed = Number(text);
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(parsed) || parsed > MAX_RUN_WALL_CLOCK_MS) {
    throw new Error(`--max-wall-clock-ms must be a positive integer no greater than ${MAX_RUN_WALL_CLOCK_MS}`);
  }
  return parsed;
}

/** Keep the legacy parser's positional behaviour but make repeated deadline
 * values an explicit usage error instead of silently choosing the last one. */
export function hasDuplicateRunMaxWallClock(argv: readonly string[]): boolean {
  let count = 0;
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--max-wall-clock-ms" || arg.startsWith("--max-wall-clock-ms=")) count++;
  }
  return count > 1;
}

export function createRunStopController(options: RunStopOptions = {}): RunStopController {
  const controller = new AbortController();
  const maxWallClockMs = parseRunMaxWallClockMs(options.maxWallClockMs);
  let reason: "timeout" | "interrupted" | undefined;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (next: "timeout" | "interrupted"): void => {
    if (closed) return;
    reason ??= next;
    controller.abort();
  };
  const check = (): void => {
    if (options.signal?.aborted) stop("interrupted");
    if (reason) throw new Error(`Run stopped: ${reason === "timeout" ? "wall-clock deadline reached" : "interrupted"}.`);
  };
  const onAbort = (): void => stop("interrupted");
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (maxWallClockMs !== undefined) {
    if (options.wait) {
      void options.wait(maxWallClockMs).then(() => stop("timeout"), () => undefined);
    } else if (!closed) {
      timer = setTimeout(() => stop("timeout"), maxWallClockMs);
      timer.unref();
    }
  }
  return {
    signal: controller.signal,
    reason: () => reason,
    check,
    close: () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    },
  };
}
