/**
 * Billing reconciliation scheduler seam (T-309).
 *
 * `reconcileEntitlements` is the sweep; this is the clock. The server starts
 * one only when `billing.reconciliationEnabled` is set (env
 * `DIRGHA_BILLING_RECONCILIATION_ENABLED=1`) — off by default, so a deployment
 * without the scheduler still behaves exactly as it did before, it just
 * cannot claim drift is being repaired unattended.
 *
 * Guarantees the tests pin down:
 *  - `start()`/`stop()` are idempotent: starting twice keeps one timer,
 *    stopping twice is a no-op.
 *  - Overlapping ticks never run concurrently: a tick that finds a run in
 *    flight joins it instead of starting a second sweep over the same rows.
 *  - `runOnce()` is the manual seam (operator tooling, tests): it returns the
 *    in-flight run's promise when one is already running.
 *  - A failed run is reported via `onError` (default: stderr) and never kills
 *    the timer; the next tick is the retry.
 *  - `stop()` clears the timer but does not cancel a run already in flight —
 *    shutdown drains it naturally because the run is bounded by per-row
 *    provider timeouts. The timer is unref'd so it never keeps a closing
 *    process alive on its own.
 */

import type { AppConfig } from "../config.ts";
import type { AppContext } from "../http/context.ts";
import { reconcileEntitlements, type ReconciliationReport, type ReconcileOptions } from "./reconcile.ts";

export const DEFAULT_BILLING_RECONCILIATION_INTERVAL_MS = 86_400_000;

export interface BillingReconciliationSchedulerOptions {
  /** Ms between automatic runs; falls back to config, then 24h. */
  intervalMs?: number;
  /** Run one sweep immediately on `start()`. Default false: first run after one interval. */
  runOnStart?: boolean;
  /** Injectable provider read for tests; defaults to the live Razorpay GET. */
  fetchSubscription?: ReconcileOptions["fetchSubscription"];
  onReport?: (report: ReconciliationReport) => void;
  onError?: (error: unknown) => void;
}

export class BillingReconciliationScheduler {
  readonly intervalMs: number;
  private readonly ctx: AppContext;
  private readonly options: BillingReconciliationSchedulerOptions;
  private timer: NodeJS.Timeout | null = null;
  private currentRun: Promise<ReconciliationReport> | null = null;

  constructor(ctx: AppContext, options: BillingReconciliationSchedulerOptions = {}) {
    this.ctx = ctx;
    this.options = options;
    const requested = options.intervalMs ?? ctx.config.billing.reconciliationIntervalMs;
    this.intervalMs =
      requested !== undefined && Number.isFinite(requested) && requested > 0
        ? Math.trunc(requested)
        : DEFAULT_BILLING_RECONCILIATION_INTERVAL_MS;
  }

  /** True while the interval timer is armed. */
  get running(): boolean {
    return this.timer !== null;
  }

  /** True while a sweep is executing (manual or tick-started). */
  get inFlight(): boolean {
    return this.currentRun !== null;
  }

  start(): void {
    if (this.timer !== null) return;
    if (this.options.runOnStart === true) {
      void this.runOnce().catch(() => undefined);
    }
    this.timer = setInterval(() => {
      void this.runOnce().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Run one sweep now, or join the sweep already running. Not declared
   * `async` on purpose: concurrent callers receive the identical promise.
   */
  runOnce(): Promise<ReconciliationReport> {
    if (this.currentRun !== null) return this.currentRun;
    const run = this.execute();
    this.currentRun = run;
    const clear = (): void => {
      if (this.currentRun === run) this.currentRun = null;
    };
    run.then(clear, clear);
    return run;
  }

  private async execute(): Promise<ReconciliationReport> {
    try {
      const report = await reconcileEntitlements(this.ctx, {
        fetchSubscription: this.options.fetchSubscription,
      });
      this.options.onReport?.(report);
      return report;
    } catch (error) {
      if (this.options.onError) {
        this.options.onError(error);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[billing-reconciliation] run failed: ${message}\n`);
      }
      throw error;
    }
  }
}

/** The scheduler is opt-in: anything but an explicit `true` means off. */
export function billingReconciliationEnabled(config: AppConfig): boolean {
  return config.billing.reconciliationEnabled === true;
}

/**
 * Create and start the scheduler when config enables it; returns `null` (and
 * starts nothing) otherwise. This is the one call the server makes.
 */
export function startBillingReconciliationScheduler(
  ctx: AppContext,
  options: BillingReconciliationSchedulerOptions = {},
): BillingReconciliationScheduler | null {
  if (!billingReconciliationEnabled(ctx.config)) return null;
  const scheduler = new BillingReconciliationScheduler(ctx, options);
  scheduler.start();
  return scheduler;
}
