/**
 * Alert state machine over SLO evaluations.
 *
 * `alertStateFor` is the pure rule: breach → `breach`; no data → `warn`
 * (an SLO we cannot measure is not healthy, but it is also not yet a
 * proven incident); within target but past the warn edge → `warn`;
 * otherwise `ok`.
 *
 * `AlertEvaluator` adds memory: each alert remembers the instant it entered
 * its current state (`since`) and whether this evaluation changed it, so a
 * dashboard can render "breaching since …" and a test can assert the exact
 * ok → warn → breach → ok transition sequence. State lives per process,
 * like the registry it reads.
 */

import type { SloEvaluation } from "./slo.ts";

export type AlertState = "ok" | "warn" | "breach";

export interface AlertRecord {
  id: string;
  sloId: string;
  state: AlertState;
  previousState: AlertState | null;
  changed: boolean;
  currentValue: number | null;
  target: number;
  warnThreshold: number;
  unit: string;
  message: string;
  /** When this state was first entered (ISO). Preserved across repeats. */
  since: string;
  evaluatedAt: string;
}

function pastWarnEdge(evaluation: SloEvaluation, value: number): boolean {
  return evaluation.comparator === "gte"
    ? value < evaluation.warnThreshold
    : value > evaluation.warnThreshold;
}

export function alertStateFor(evaluation: SloEvaluation): AlertState {
  if (evaluation.status === "breach") return "breach";
  if (evaluation.status === "insufficient_data" || evaluation.currentValue === null) return "warn";
  if (pastWarnEdge(evaluation, evaluation.currentValue)) return "warn";
  return "ok";
}

export class AlertEvaluator {
  private readonly states = new Map<string, { state: AlertState; since: Date }>();
  private lastRecords: AlertRecord[] = [];
  private lastBillingRecords: AlertRecord[] = [];

  reset(): void {
    this.states.clear();
    this.lastRecords = [];
    this.lastBillingRecords = [];
  }

  /** Records from the most recent `evaluate` call (empty before the first). */
  current(): AlertRecord[] {
    return this.lastRecords;
  }

  /** Records from the most recent `evaluateBilling` call (empty before the first). */
  currentBilling(): AlertRecord[] {
    return this.lastBillingRecords;
  }

  evaluate(evaluations: readonly SloEvaluation[], now: Date = new Date()): AlertRecord[] {
    const records = evaluations.map((evaluation) => this.recordFor(evaluation, now));
    this.lastRecords = records;
    return records;
  }

  /**
   * Billing reconciliation alerts (T-309) over `BILLING_SLO_DEFINITIONS`
   * evaluations. Same state machine and same shared state map — the billing
   * ids never collide with the service SLO ids — but kept out of `current()`
   * so the service-SLO alert list the dashboard renders is unchanged. Missing
   * data (no run yet) alerts `warn`, exactly like a service SLO.
   */
  evaluateBilling(evaluations: readonly SloEvaluation[], now: Date = new Date()): AlertRecord[] {
    const records = evaluations.map((evaluation) => this.recordFor(evaluation, now));
    this.lastBillingRecords = records;
    return records;
  }

  private recordFor(evaluation: SloEvaluation, now: Date): AlertRecord {
    const state = alertStateFor(evaluation);
    const previous = this.states.get(evaluation.id);
    const changed = previous === undefined || previous.state !== state;
    const since = changed || previous === undefined ? now : previous.since;
    if (changed || previous === undefined) {
      this.states.set(evaluation.id, { state, since: now });
    }
    return {
      id: `slo:${evaluation.id}`,
      sloId: evaluation.id,
      state,
      previousState: previous?.state ?? null,
      changed: previous !== undefined && changed,
      currentValue: evaluation.currentValue,
      target: evaluation.target,
      warnThreshold: evaluation.warnThreshold,
      unit: evaluation.unit,
      message: evaluation.message,
      since: since.toISOString(),
      evaluatedAt: now.toISOString(),
    } satisfies AlertRecord;
  }
}
