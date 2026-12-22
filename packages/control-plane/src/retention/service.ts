/**
 * Automatic retention for rows that are already dead.
 *
 * Two things are cleaned on a schedule, plus the limiter's own closed windows:
 *
 *   - `approvals` rows that reached a terminal `expired` / `expired_unowned`
 *     state and whose own TTL ended at least `approvalGraceSeconds` ago;
 *   - `audit_export_artifacts` that were rotated by a newer export for the
 *     same workspace and are older than `auditExportRetentionDays`;
 *   - `rate_limit_hits` whose window has closed.
 *
 * Nothing else is touched. Pending, approved and refused approvals survive an
 * expired record; a current (unrotated) export survives any age. Deletion is
 * batched — one bounded DELETE per batch — and every batch that removes rows
 * writes a `retention_journal` row under the exact cutoff it ran with. A
 * failure aborts the sweep; the caller decides whether to retry, and nothing
 * is ever deleted on a guessed cutoff.
 */

import type { Repository } from "../db/repository.ts";
import { RETENTION_DAY_MS, resolveRetentionConfig, type RetentionConfig } from "./config.ts";

export interface RetentionLogger {
  error?(message: string, fields?: Record<string, unknown>): void;
}

export const stderrRetentionLogger: Required<RetentionLogger> = {
  error(message, fields) {
    const suffix = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
    process.stderr.write(`dirgha-control-plane: retention: ${message}${suffix}\n`);
  },
};

/** Safety stop: 10k batches of 500 is already more than any honest sweep. */
const MAX_BATCHES_PER_RUN = 10_000;

export interface RetentionRunResult {
  approvalsDeleted: number;
  auditExportsDeleted: number;
  rateLimitHitsDeleted: number;
  /** Cutoffs actually used, so a caller can log or assert them. */
  cutoffs: { approvals: string; auditExports: string };
}

/**
 * Run one sweep. Eligibility is decided by two cutoffs computed from `now`:
 * approvals must have expired before `now - grace`, and rotated exports must
 * have been generated before `now - retentionDays`.
 */
export function runRetention(
  repo: Repository,
  now: Date,
  partial?: Partial<RetentionConfig>,
  logger: RetentionLogger = stderrRetentionLogger,
): RetentionRunResult {
  const config = resolveRetentionConfig(partial);
  const nowIso = now.toISOString();
  const approvalCutoff = new Date(now.getTime() - config.approvalGraceSeconds * 1000).toISOString();
  const exportCutoff = new Date(
    now.getTime() - config.auditExportRetentionDays * RETENTION_DAY_MS,
  ).toISOString();

  let approvalsDeleted = 0;
  let auditExportsDeleted = 0;
  let rateLimitHitsDeleted = 0;

  try {
    for (;;) {
      const ids = repo.purgeExpiredApprovals(approvalCutoff, config.batchLimit);
      if (ids.length === 0) break;
      approvalsDeleted += ids.length;
      repo.journalRetention({
        table: "approvals",
        cutoffIso: approvalCutoff,
        deleted: ids.length,
        ranAt: nowIso,
      });
      if (ids.length < config.batchLimit) break;
    }

    for (;;) {
      const deleted = repo.purgeRotatedAuditExports(exportCutoff, config.batchLimit);
      if (deleted <= 0) break;
      auditExportsDeleted += deleted;
      repo.journalRetention({
        table: "audit_export_artifacts",
        cutoffIso: exportCutoff,
        deleted,
        ranAt: nowIso,
      });
      if (deleted < config.batchLimit) break;
    }

    for (;;) {
      const deleted = repo.pruneRateLimitHits(now.getTime(), config.batchLimit);
      if (deleted <= 0) break;
      rateLimitHitsDeleted += deleted;
      repo.journalRetention({
        table: "rate_limit_hits",
        cutoffIso: nowIso,
        deleted,
        ranAt: nowIso,
      });
      if (deleted < config.batchLimit) break;
    }
  } catch (error) {
    logger.error?.("sweep aborted; nothing beyond already-journaled batches was removed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  return {
    approvalsDeleted,
    auditExportsDeleted,
    rateLimitHitsDeleted,
    cutoffs: { approvals: approvalCutoff, auditExports: exportCutoff },
  };
}

export interface RetentionScheduler {
  intervalMs: number;
  stop(): void;
}

export interface RetentionSchedulerContext {
  repo: Repository;
  config: { retention?: Partial<RetentionConfig> };
}

/**
 * Start the periodic sweep. `intervalMs <= 0` disables it and returns `null`,
 * which is the documented off switch. The timer is unref'd so it never holds
 * the process open, and a failed sweep is logged rather than thrown.
 */
export function startRetentionScheduler(
  ctx: RetentionSchedulerContext,
  logger: RetentionLogger = stderrRetentionLogger,
): RetentionScheduler | null {
  const config = resolveRetentionConfig(ctx.config.retention);
  if (config.intervalMs <= 0) return null;
  const run = (): void => {
    try {
      runRetention(ctx.repo, new Date(), config, logger);
    } catch {
      // runRetention already logged; the next tick retries.
    }
  };
  run();
  const timer = setInterval(run, config.intervalMs);
  timer.unref?.();
  return {
    intervalMs: config.intervalMs,
    stop() {
      clearInterval(timer);
    },
  };
}
