/**
 * Foreground automation scheduler. The service manager owns process lifetime;
 * this loop owns polling, cooperative signal shutdown and one tick at a time.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { AutomationRunResult, AutomationService } from "./service.js";

export const AUTOMATION_DEFAULT_POLL_INTERVAL_MS = 30_000;
export const AUTOMATION_MIN_POLL_INTERVAL_MS = 1000;

export interface AutomationDaemonResult {
  ticks: number;
  results: number;
  failures: number;
}

export interface AutomationDaemonOptions {
  intervalMs?: number;
  signal?: AbortSignal;
  installSignalHandlers?: boolean;
  onTick?: (results: AutomationRunResult[], result: AutomationDaemonResult) => void | Promise<void>;
}

/** Poll until SIGINT, SIGTERM, or the supplied signal aborts. */
export async function serveAutomations(
  service: AutomationService,
  options: AutomationDaemonOptions = {},
): Promise<AutomationDaemonResult> {
  const intervalMs = options.intervalMs ?? AUTOMATION_DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isInteger(intervalMs) || intervalMs < AUTOMATION_MIN_POLL_INTERVAL_MS) {
    throw new Error(`automation poll interval must be an integer >= ${AUTOMATION_MIN_POLL_INTERVAL_MS} ms`);
  }
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  const stop = (): void => {
    if (timer) clearTimeout(timer);
    const resolve = wake;
    wake = undefined;
    resolve?.();
    controller.abort();
  };
  const externalAbort = (): void => stop();
  if (options.signal?.aborted) stop();
  else options.signal?.addEventListener("abort", externalAbort, { once: true });
  if (options.installSignalHandlers !== false) {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }

  const result: AutomationDaemonResult = { ticks: 0, results: 0, failures: 0 };
  try {
    while (!controller.signal.aborted) {
      const results = await service.tick(undefined, controller.signal);
      result.ticks += 1;
      result.results += results.length;
      result.failures += results.filter((run) => run.status === "error").length;
      await options.onTick?.(results, { ...result });
      if (controller.signal.aborted) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(() => {
          wake = undefined;
          timer = undefined;
          resolve();
        }, intervalMs);
        // The controller may have fired between the last abort check and
        // installing this timer. Resolve that sleep rather than stranding it.
        if (controller.signal.aborted) stop();
      });
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", externalAbort);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
