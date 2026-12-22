/**
 * Retention knobs and their defaults. Kept dependency-free so `config.ts` can
 * import the constants without pulling in the repository.
 *
 * The defaults are conservative on purpose: a deployment that sets nothing
 * keeps expired approvals for a day past their TTL, rotated audit exports for
 * ninety days and terminal operational records for a quarter. Retention only
 * ever removes rows that are already dead or that belong to a closed record.
 *
 * Every window is an explicit, documented knob. A malformed value is refused
 * at startup by `config.ts` rather than silently converted into "keep
 * forever" or "delete now": the sweep never runs on a guessed cutoff.
 */

export const RETENTION_DAY_MS = 86_400_000;

/** A window longer than this is a configuration mistake, not a policy. */
export const RETENTION_MAX_DAYS = 3_650;

/** Keep an expired approval this long after its own TTL before deleting it. */
export const DEFAULT_APPROVAL_RETENTION_GRACE_SECONDS = 86_400;

/** Keep a rotated audit-export artifact this many days. */
export const DEFAULT_AUDIT_EXPORT_RETENTION_DAYS = 90;

/**
 * Grace after an ephemeral row's own expiry before it is removed (single-use
 * OAuth states, MFA challenges, pairing codes, presence rows, idempotency
 * keys). One hour absorbs clock skew without keeping live rows.
 */
export const DEFAULT_EPHEMERAL_GRACE_SECONDS = 3_600;

/** Keep terminal operational rows (fired timers, delivered provider events). */
export const DEFAULT_TERMINAL_RECORD_RETENTION_DAYS = 90;

/** Keep an expired/revoked session or an unaccepted expired invite. */
export const DEFAULT_ACCESS_RETENTION_DAYS = 30;

/** Keep a terminal contact submission (sent, failed, skipped, spam). */
export const DEFAULT_CONTACT_SUBMISSION_RETENTION_DAYS = 180;

/** Keep a billing webhook dedupe row; long, because replays must stay deduped. */
export const DEFAULT_BILLING_WEBHOOK_RETENTION_DAYS = 400;

/** Keep a per-step cost ledger row; a year is enough to reconcile a contract. */
export const DEFAULT_COST_LEDGER_RETENTION_DAYS = 365;

/** Keep the workspace event replay stream. */
export const DEFAULT_EVENT_RETENTION_DAYS = 90;

/** Rows removed by one DELETE statement; the sweep repeats until drained. */
export const DEFAULT_RETENTION_BATCH_LIMIT = 500;

/** Automatic sweep period. `0` disables the scheduler (manual runs still work). */
export const DEFAULT_RETENTION_INTERVAL_MS = 21_600_000;

export interface RetentionConfig {
  /** Seconds an expired approval is kept after its own TTL before deletion. */
  approvalGraceSeconds: number;
  /** Days a rotated audit-export artifact is kept before deletion. */
  auditExportRetentionDays: number;
  /** Grace after an ephemeral row expires before it is deleted. */
  ephemeralGraceSeconds: number;
  /** Days a terminal operational row is kept after it became terminal. */
  terminalRecordRetentionDays: number;
  /** Days a dead session, invite or share is kept after expiry/revocation. */
  accessRetentionDays: number;
  /** Days a terminal contact submission is kept. */
  contactSubmissionRetentionDays: number;
  /** Days a billing webhook dedupe row is kept. */
  billingWebhookRetentionDays: number;
  /** Days a cost-ledger row is kept. */
  costLedgerRetentionDays: number;
  /** Days the workspace event stream is kept. */
  eventRetentionDays: number;
  /** Rows removed per DELETE statement. */
  batchLimit: number;
  /** Automatic sweep period in milliseconds; `0` disables the timer. */
  intervalMs: number;
}

export const DEFAULT_RETENTION_CONFIG: RetentionConfig = {
  approvalGraceSeconds: DEFAULT_APPROVAL_RETENTION_GRACE_SECONDS,
  auditExportRetentionDays: DEFAULT_AUDIT_EXPORT_RETENTION_DAYS,
  ephemeralGraceSeconds: DEFAULT_EPHEMERAL_GRACE_SECONDS,
  terminalRecordRetentionDays: DEFAULT_TERMINAL_RECORD_RETENTION_DAYS,
  accessRetentionDays: DEFAULT_ACCESS_RETENTION_DAYS,
  contactSubmissionRetentionDays: DEFAULT_CONTACT_SUBMISSION_RETENTION_DAYS,
  billingWebhookRetentionDays: DEFAULT_BILLING_WEBHOOK_RETENTION_DAYS,
  costLedgerRetentionDays: DEFAULT_COST_LEDGER_RETENTION_DAYS,
  eventRetentionDays: DEFAULT_EVENT_RETENTION_DAYS,
  batchLimit: DEFAULT_RETENTION_BATCH_LIMIT,
  intervalMs: DEFAULT_RETENTION_INTERVAL_MS,
};

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const candidate = Number.isFinite(value) ? Math.trunc(value as number) : fallback;
  return Math.min(Math.max(candidate, min), max);
}

/** Clamp a partially supplied config (tests, hand-built contexts) to safe bounds. */
export function resolveRetentionConfig(partial?: Partial<RetentionConfig>): RetentionConfig {
  const secondsMax = RETENTION_MAX_DAYS * 86_400;
  return {
    approvalGraceSeconds: clampInt(
      partial?.approvalGraceSeconds,
      DEFAULT_RETENTION_CONFIG.approvalGraceSeconds,
      0,
      secondsMax,
    ),
    auditExportRetentionDays: clampInt(
      partial?.auditExportRetentionDays,
      DEFAULT_RETENTION_CONFIG.auditExportRetentionDays,
      0,
      RETENTION_MAX_DAYS,
    ),
    ephemeralGraceSeconds: clampInt(
      partial?.ephemeralGraceSeconds,
      DEFAULT_RETENTION_CONFIG.ephemeralGraceSeconds,
      0,
      secondsMax,
    ),
    terminalRecordRetentionDays: clampInt(
      partial?.terminalRecordRetentionDays,
      DEFAULT_RETENTION_CONFIG.terminalRecordRetentionDays,
      0,
      RETENTION_MAX_DAYS,
    ),
    accessRetentionDays: clampInt(
      partial?.accessRetentionDays,
      DEFAULT_RETENTION_CONFIG.accessRetentionDays,
      0,
      RETENTION_MAX_DAYS,
    ),
    contactSubmissionRetentionDays: clampInt(
      partial?.contactSubmissionRetentionDays,
      DEFAULT_RETENTION_CONFIG.contactSubmissionRetentionDays,
      0,
      RETENTION_MAX_DAYS,
    ),
    billingWebhookRetentionDays: clampInt(
      partial?.billingWebhookRetentionDays,
      DEFAULT_RETENTION_CONFIG.billingWebhookRetentionDays,
      0,
      RETENTION_MAX_DAYS,
    ),
    costLedgerRetentionDays: clampInt(
      partial?.costLedgerRetentionDays,
      DEFAULT_RETENTION_CONFIG.costLedgerRetentionDays,
      0,
      RETENTION_MAX_DAYS,
    ),
    eventRetentionDays: clampInt(
      partial?.eventRetentionDays,
      DEFAULT_RETENTION_CONFIG.eventRetentionDays,
      0,
      RETENTION_MAX_DAYS,
    ),
    batchLimit: clampInt(partial?.batchLimit, DEFAULT_RETENTION_CONFIG.batchLimit, 1, 5_000),
    intervalMs: clampInt(partial?.intervalMs, DEFAULT_RETENTION_CONFIG.intervalMs, 0, Number.MAX_SAFE_INTEGER),
  };
}
