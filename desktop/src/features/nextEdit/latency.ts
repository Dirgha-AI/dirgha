/**
 * Latency-budgeted next-edit runner.
 *
 * Clock and timers are injected so budget behavior and p95 measurements are
 * deterministic in tests. The runner aborts the provider at the budget and
 * ignores any resolution that arrives after the deadline (no late ghost text).
 */

import type {
  NextEditProvider,
  NextEditRequest,
  NextEditRunStatus,
  NextEditSuggestion,
} from "./types";

export interface TimerApi {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const DEFAULT_TIMERS: TimerApi = {
  setTimeout(handler, ms) {
    return setTimeout(handler, ms);
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export const DEFAULT_LATENCY_BUDGET_MS = 800;

export interface NextEditBudgetOptions {
  budgetMs?: number;
  now?: () => number;
  timers?: TimerApi;
  /** External cancellation (for example a newer edit superseding this one). */
  signal?: AbortSignal;
}

export interface NextEditRunResult {
  status: NextEditRunStatus;
  suggestion: NextEditSuggestion | null;
  suggestions: NextEditSuggestion[];
  /** Measured from the triggering edit (`lastEditAt`) to shown/aborted. */
  latencyMs: number;
  aborted: boolean;
  error?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Nearest-rank percentile; `fraction` is in (0, 1]. */
export function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const clamped = Math.min(1, Math.max(0, fraction));
  const rank = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(clamped * sorted.length) - 1),
  );
  return sorted[rank] ?? 0;
}

export function p95(values: readonly number[]): number {
  return percentile(values, 0.95);
}

export function runNextEditWithBudget(
  provider: NextEditProvider,
  request: NextEditRequest,
  options: NextEditBudgetOptions = {},
): Promise<NextEditRunResult> {
  const budgetMs = Math.max(
    0,
    options.budgetMs ?? DEFAULT_LATENCY_BUDGET_MS,
  );
  const now = options.now ?? (() => Date.now());
  const timers = options.timers ?? DEFAULT_TIMERS;
  const startedAt = request.lastEditAt ?? now();
  const controller = new AbortController();
  let settled = false;
  let timer: unknown = null;

  return new Promise<NextEditRunResult>((resolve) => {
    const cleanup = () => {
      if (timer !== null) {
        timers.clearTimeout(timer);
        timer = null;
      }
      options.signal?.removeEventListener("abort", onExternalAbort);
    };

    const finish = (result: NextEditRunResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const elapsedNow = () => Math.max(0, now() - startedAt);

    const onTimeout = () => {
      controller.abort();
      finish({
        status: "timeout",
        suggestion: null,
        suggestions: [],
        latencyMs: elapsedNow(),
        aborted: true,
      });
    };

    const onExternalAbort = () => {
      controller.abort();
      finish({
        status: "cancelled",
        suggestion: null,
        suggestions: [],
        latencyMs: elapsedNow(),
        aborted: true,
      });
    };

    if (options.signal?.aborted) {
      onExternalAbort();
      return;
    }
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    if (budgetMs <= 0) {
      onTimeout();
      return;
    }
    timer = timers.setTimeout(onTimeout, budgetMs);

    Promise.resolve()
      .then(() => provider.predict(request, { signal: controller.signal }))
      .then(
        (suggestions) => {
          if (settled) return;
          const elapsed = elapsedNow();
          if (controller.signal.aborted || elapsed > budgetMs) {
            controller.abort();
            finish({
              status: "timeout",
              suggestion: null,
              suggestions: [],
              latencyMs: elapsed,
              aborted: true,
            });
            return;
          }
          const list = Array.isArray(suggestions) ? suggestions : [];
          finish({
            status: list.length > 0 ? "suggestion" : "empty",
            suggestion: list[0] ?? null,
            suggestions: list,
            latencyMs: elapsed,
            aborted: false,
          });
        },
        (error) => {
          if (settled) return;
          finish({
            status: controller.signal.aborted ? "timeout" : "error",
            suggestion: null,
            suggestions: [],
            latencyMs: elapsedNow(),
            aborted: controller.signal.aborted,
            error: errorMessage(error),
          });
        },
      );
  });
}
