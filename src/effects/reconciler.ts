/**
 * OUTCOME_UNKNOWN reconciler for the idempotent effect journal. Guarantees at
 * most one dispatch per idempotency key: a committed key never dispatches
 * again, an ambiguous or unacknowledged dispatch never retries blindly, and a
 * probe must prove "not_applied" before a single re-dispatch is permitted.
 */
import { EffectJournal, type EffectRecord } from "./effect-journal.js";

export interface EffectContext<P> {
  key: string;
  payload: P;
  attempt: number;
}
/** "applied" = external system definitely performed it; "not_applied" = definitely did not. */
export type EffectProbeVerdict = "applied" | "not_applied" | "unknown";
export interface EffectDefinition<P, R> {
  effectType: string;
  dispatch(context: EffectContext<P>): Promise<R> | R;
  probe?(record: EffectRecord): Promise<EffectProbeVerdict> | EffectProbeVerdict;
}
export type EffectOutcome<R> =
  | { status: "committed"; deduplicated: boolean; attempts: number; result: R | null }
  | { status: "failed"; attempts: number; error: string }
  | { status: "outcome_unknown"; attempts: number };

/** Throw only when the provider confirmed the effect did not happen. Any other error is ambiguous. */
export class DefiniteEffectFailure extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DefiniteEffectFailure";
  }
}

async function probeEffect<P, R>(definition: EffectDefinition<P, R>, record: EffectRecord): Promise<EffectProbeVerdict> {
  if (!definition.probe) return "unknown";
  try {
    return await definition.probe(record);
  } catch {
    return "unknown";
  }
}

/** Run one keyed effect against the journal, dispatching only when the key owns the attempt. */
export async function executeEffect<P, R>(
  journal: EffectJournal,
  key: string,
  payload: P,
  definition: EffectDefinition<P, R>,
  options: { retryFailed?: boolean } = {},
): Promise<EffectOutcome<R>> {
  const begun = journal.begin(key, definition.effectType, payload);
  let record = begun.record;
  if (record.state === "COMMITTED") {
    return { status: "committed", deduplicated: true, attempts: record.attempts, result: record.result as R | null };
  }
  if (record.state === "FAILED") {
    if (!options.retryFailed) return { status: "failed", attempts: record.attempts, error: record.error ?? "effect failed" };
    record = journal.requeue(key);
  }
  if (record.state === "OUTCOME_UNKNOWN") {
    const verdict = await probeEffect(definition, record);
    if (verdict === "applied") {
      const committed = journal.commit(key, record.result ?? { reconciled: true });
      return { status: "committed", deduplicated: true, attempts: committed.attempts, result: committed.result as R | null };
    }
    if (verdict !== "not_applied") return { status: "outcome_unknown", attempts: record.attempts };
    record = journal.requeue(key);
  }
  // PENDING: this caller owns the single dispatch for the key.
  try {
    const result = await definition.dispatch({ key, payload, attempt: record.attempts });
    const committed = journal.commit(key, result);
    return { status: "committed", deduplicated: false, attempts: committed.attempts, result };
  } catch (error) {
    if (error instanceof DefiniteEffectFailure) {
      const failed = journal.fail(key, error.message);
      return { status: "failed", attempts: failed.attempts, error: error.message };
    }
    const unknown = journal.markOutcomeUnknown(key);
    return { status: "outcome_unknown", attempts: unknown.attempts };
  }
}

export interface ReconcileReport {
  recoveredPending: number;
  committedByProbe: string[];
  reDispatched: string[];
  dispatchFailed: string[];
  unresolved: string[];
}

/** Restart-time sweep: settle every effect a dead process left in flight. */
export class EffectReconciler {
  constructor(private readonly journal: EffectJournal) {}

  async reconcile<P, R>(definition: EffectDefinition<P, R>): Promise<ReconcileReport> {
    const report: ReconcileReport = {
      recoveredPending: 0, committedByProbe: [], reDispatched: [], dispatchFailed: [], unresolved: [],
    };
    const pending = this.journal.recoverPending();
    report.recoveredPending = pending.filter((record) => record.effectType === definition.effectType).length;
    for (const entry of this.journal.list({ state: "OUTCOME_UNKNOWN", effectType: definition.effectType })) {
      const verdict = await probeEffect(definition, entry);
      if (verdict === "applied") {
        this.journal.commit(entry.idempotencyKey, entry.result ?? { reconciled: true });
        report.committedByProbe.push(entry.idempotencyKey);
        continue;
      }
      if (verdict !== "not_applied") {
        report.unresolved.push(entry.idempotencyKey);
        continue;
      }
      report.reDispatched.push(entry.idempotencyKey);
      const outcome = await executeEffect(this.journal, entry.idempotencyKey, entry.payload as P, definition);
      if (outcome.status === "failed") report.dispatchFailed.push(entry.idempotencyKey);
      else if (outcome.status === "outcome_unknown") report.unresolved.push(entry.idempotencyKey);
    }
    return report;
  }
}
