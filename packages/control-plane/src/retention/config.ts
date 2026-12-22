/**
 * Retention knobs and their defaults. Kept dependency-free so `config.ts` can
 * import the constants without pulling in the repository.
 *
 * The defaults are conservative on purpose: a deployment that sets nothing
 * keeps expired approvals for a day past their TTL and rotated audit exports
 * for ninety days. Retention only ever removes rows that are already dead
 * (expired approvals, rotated export artifacts, closed rate-limit windows).
 */

export const RETENTION_DAY_MS = 86_400_000;

/** A window longer than this is a configuration mistake, not a policy. */
export const RETENTION_MAX_DAYS = 3_650;

/** Keep an expired approval this long after its own TTL before deleting it. */
export const DEFAULT_APPROVAL_RETENTION_GRACE_SECONDS = 86_400;

/** Keep a rotated audit-export artifact this many days. */
export const DEFAULT_AUDIT_EXPORT_RETENTION_DAYS = 90;

/** Rows removed by one DELETE statement; the sweep repeats until drained. */
export const DEFAULT_RETENTION_BATCH_LIMIT = 500;

/** Automatic sweep period. `0` disables the scheduler (manual runs still work). */
export const DEFAULT_RETENTION_INTERVAL_MS = 21_600_000;

export interface RetentionConfig {
  /** Seconds an expired approval is kept after its own TTL before deletion. */
  approvalGraceSeconds: number;
  /** Days a rotated audit-export artifact is kept before deletion. */
  auditExportRetentionDays: number;
  /** Rows removed per DELETE statement. */
  batchLimit: number;
  /** Automatic sweep period in milliseconds; `0` disables the timer. */
  intervalMs: number;
}

export const DEFAULT_RETENTION_CONFIG: RetentionConfig = {
  approvalGraceSeconds: DEFAULT_APPROVAL_RETENTION_GRACE_SECONDS,
  auditExportRetentionDays: DEFAULT_AUDIT_EXPORT_RETENTION_DAYS,
  batchLimit: DEFAULT_RETENTION_BATCH_LIMIT,
  intervalMs: DEFAULT_RETENTION_INTERVAL_MS,
};

/** Clamp a partially supplied config (tests, hand-built contexts) to safe bounds. */
export function resolveRetentionConfig(partial?: Partial<RetentionConfig>): RetentionConfig {
  const grace = Math.trunc(partial?.approvalGraceSeconds ?? DEFAULT_RETENTION_CONFIG.approvalGraceSeconds);
  const days = Math.trunc(partial?.auditExportRetentionDays ?? DEFAULT_RETENTION_CONFIG.auditExportRetentionDays);
  const batch = Math.trunc(partial?.batchLimit ?? DEFAULT_RETENTION_CONFIG.batchLimit);
  const interval = Math.trunc(partial?.intervalMs ?? DEFAULT_RETENTION_CONFIG.intervalMs);
  return {
    approvalGraceSeconds: Math.min(Math.max(Number.isFinite(grace) ? grace : 0, 0), RETENTION_MAX_DAYS * 86_400),
    auditExportRetentionDays: Math.min(Math.max(Number.isFinite(days) ? days : 0, 0), RETENTION_MAX_DAYS),
    batchLimit: Math.min(Math.max(Number.isFinite(batch) ? batch : 1, 1), 5_000),
    intervalMs: Math.max(Number.isFinite(interval) ? interval : 0, 0),
  };
}
