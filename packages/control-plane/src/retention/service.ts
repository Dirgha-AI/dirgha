/**
 * Automatic retention for rows that are already dead.
 *
 * The sweep covers the tables that grow without a natural bound and whose
 * older rows are no longer reachable in a useful way. Two rules shape every
 * entry:
 *
 *   1. Only a row that is already dead (its own expiry or terminal state has
 *      passed) or that belongs to a closed record is eligible. A pending
 *      approval, an unexpired session, an unaccepted-but-live invite, a
 *      queued timer and a pending contact submission are never selected.
 *   2. Every batch that removes rows writes a `retention_journal` row under
 *      the exact cutoff it ran with, in the same transaction as the delete.
 *
 * The sweep covers: expired approvals, rotated audit exports, closed
 * rate-limit windows, elapsed login lockouts, expired sessions / invites /
 * share tokens, expired OAuth states, MFA challenges, pairing codes and
 * presence rows, closed idempotency windows, fired/cancelled timers,
 * delivered provider-event dedupe rows, terminal contact submissions, old
 * billing webhook dedupe rows, the workspace event replay stream and the
 * per-step cost ledger.
 *
 * It deliberately does not touch evidence, audit chains, billing records,
 * pilot records, run records or the journal itself. Those are documented
 * non-coverage in `packages/control-plane/README.md`.
 */

import type { Repository } from "../db/repository.ts";
import { RETENTION_DAY_MS, resolveRetentionConfig, type RetentionConfig } from "./config.ts";
import { runScheduledWorkspacePurges } from "./purge.ts";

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
  /** Rows removed per table in this sweep. Tables that removed nothing are omitted. */
  deletedByTable: Record<string, number>;
  /** Cutoffs actually used, so a caller can log or assert them. */
  cutoffs: {
    approvals: string;
    auditExports: string;
    ephemeral: string;
    terminalRecords: string;
    access: string;
    contactSubmissions: string;
    billingWebhooks: string;
    costLedger: string;
    events: string;
    now: string;
  };
}

interface Sweep {
  table: string;
  cutoffIso: string;
  /** Delete one bounded batch and return the number of rows removed. */
  purge(limit: number): number;
}

/**
 * Run one sweep. Eligibility is decided by cutoffs computed from `now`:
 * every window ends before `now - window`, and nothing is ever deleted on a
 * guessed or partial cutoff. A failure aborts the sweep; the caller decides
 * whether to retry, and nothing beyond already-journaled batches is removed.
 */
export function runRetention(
  repo: Repository,
  now: Date,
  partial?: Partial<RetentionConfig>,
  logger: RetentionLogger = stderrRetentionLogger,
): RetentionRunResult {
  const config = resolveRetentionConfig(partial);
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const daysAgo = (days: number): string => new Date(nowMs - days * RETENTION_DAY_MS).toISOString();
  const secondsAgo = (seconds: number): string => new Date(nowMs - seconds * 1000).toISOString();

  const approvalCutoff = secondsAgo(config.approvalGraceSeconds);
  const exportCutoff = daysAgo(config.auditExportRetentionDays);
  const ephemeralCutoff = secondsAgo(config.ephemeralGraceSeconds);
  const terminalCutoff = daysAgo(config.terminalRecordRetentionDays);
  const accessCutoff = daysAgo(config.accessRetentionDays);
  const contactCutoff = daysAgo(config.contactSubmissionRetentionDays);
  const billingWebhookCutoff = daysAgo(config.billingWebhookRetentionDays);
  const costLedgerCutoff = daysAgo(config.costLedgerRetentionDays);
  const eventCutoff = daysAgo(config.eventRetentionDays);

  const sweeps: Sweep[] = [
    // Pre-existing coverage, kept first so the journal order is stable.
    {
      table: "approvals",
      cutoffIso: approvalCutoff,
      purge: (limit) => repo.purgeExpiredApprovals(approvalCutoff, limit).length,
    },
    {
      table: "audit_export_artifacts",
      cutoffIso: exportCutoff,
      purge: (limit) => repo.purgeRotatedAuditExports(exportCutoff, limit),
    },
    {
      table: "rate_limit_hits",
      cutoffIso: nowIso,
      purge: (limit) => repo.pruneRateLimitHits(nowMs, limit),
    },
    // Dead ephemeral rows: the row's own expiry has passed.
    {
      table: "login_lockouts",
      cutoffIso: nowIso,
      purge: (limit) => repo.pruneLoginLockouts(nowMs, limit),
    },
    { table: "oauth_states", cutoffIso: ephemeralCutoff, purge: (l) => repo.purgeExpiredOauthStates(ephemeralCutoff, l) },
    {
      table: "mfa_challenges",
      cutoffIso: ephemeralCutoff,
      purge: (l) => repo.purgeExpiredMfaChallenges(ephemeralCutoff, l),
    },
    {
      table: "webauthn_challenges",
      cutoffIso: ephemeralCutoff,
      purge: (l) => repo.purgeExpiredWebAuthnChallenges(ephemeralCutoff, l),
    },
    { table: "pairing_codes", cutoffIso: ephemeralCutoff, purge: (l) => repo.purgeExpiredPairingCodes(ephemeralCutoff, l) },
    {
      table: "shared_project_presence",
      cutoffIso: ephemeralCutoff,
      purge: (l) => repo.purgeExpiredSharedProjectPresence(ephemeralCutoff, l),
    },
    {
      table: "idempotency_keys",
      cutoffIso: ephemeralCutoff,
      purge: (l) => repo.purgeExpiredIdempotencyKeys(ephemeralCutoff, l),
    },
    // Dead access rows: expired sessions, unaccepted expired invites, expired shares.
    { table: "sessions", cutoffIso: accessCutoff, purge: (l) => repo.purgeExpiredSessions(accessCutoff, l) },
    {
      table: "workspace_invites",
      cutoffIso: accessCutoff,
      purge: (l) => repo.purgeDeadWorkspaceInvites(accessCutoff, l),
    },
    { table: "run_shares", cutoffIso: accessCutoff, purge: (l) => repo.purgeExpiredRunShares(accessCutoff, l) },
    // Terminal operational rows.
    {
      table: "automation_timers",
      cutoffIso: terminalCutoff,
      purge: (l) => repo.purgeTerminalAutomationTimers(terminalCutoff, l),
    },
    {
      table: "automation_event_deliveries",
      cutoffIso: terminalCutoff,
      purge: (l) => repo.purgeAutomationEventDeliveries(terminalCutoff, l),
    },
    {
      table: "contact_submissions",
      cutoffIso: contactCutoff,
      purge: (l) => repo.purgeTerminalContactSubmissions(contactCutoff, l),
    },
    {
      table: "billing_webhook_events",
      cutoffIso: billingWebhookCutoff,
      purge: (l) => repo.purgeBillingWebhookEvents(billingWebhookCutoff, l),
    },
    { table: "events", cutoffIso: eventCutoff, purge: (l) => repo.purgeEvents(eventCutoff, l) },
    { table: "avatar_cost_ledger", cutoffIso: costLedgerCutoff, purge: (l) => repo.purgeCostLedger(costLedgerCutoff, l) },
  ];

  const deletedByTable: Record<string, number> = {};
  let approvalsDeleted = 0;
  let auditExportsDeleted = 0;
  let rateLimitHitsDeleted = 0;

  try {
    for (const sweep of sweeps) {
      let deletedForTable = 0;
      for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
        // Delete and journal in one transaction: a journal row either exists
        // for the batch that was removed or the batch was rolled back.
        const deleted = repo.transaction(() => {
          const removed = sweep.purge(config.batchLimit);
          if (removed > 0) {
            repo.journalRetention({
              table: sweep.table,
              cutoffIso: sweep.cutoffIso,
              deleted: removed,
              ranAt: nowIso,
            });
          }
          return removed;
        });
        if (deleted <= 0) break;
        deletedForTable += deleted;
        if (deleted < config.batchLimit) break;
      }
      if (deletedForTable > 0) deletedByTable[sweep.table] = deletedForTable;
    }
  } catch (error) {
    logger.error?.("sweep aborted; nothing beyond already-journaled batches was removed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  approvalsDeleted = deletedByTable.approvals ?? 0;
  auditExportsDeleted = deletedByTable.audit_export_artifacts ?? 0;
  rateLimitHitsDeleted = deletedByTable.rate_limit_hits ?? 0;

  return {
    approvalsDeleted,
    auditExportsDeleted,
    rateLimitHitsDeleted,
    deletedByTable,
    cutoffs: {
      approvals: approvalCutoff,
      auditExports: exportCutoff,
      ephemeral: ephemeralCutoff,
      terminalRecords: terminalCutoff,
      access: accessCutoff,
      contactSubmissions: contactCutoff,
      billingWebhooks: billingWebhookCutoff,
      costLedger: costLedgerCutoff,
      events: eventCutoff,
      now: nowIso,
    },
  };
}

export interface RetentionScheduler {
  intervalMs: number;
  stop(): void;
}

export interface RetentionSchedulerContext {
  repo: Repository;
  config: { retention?: Partial<RetentionConfig>; masterKey?: string | null };
}

/**
 * Start the periodic sweep. `intervalMs <= 0` disables it and returns `null`,
 * which is the documented off switch. The timer is unref'd so it never holds
 * the process open, and a failed sweep is logged rather than thrown.
 *
 * Each tick runs the global dead-row sweep and then the per-workspace TTL
 * purge for every workspace with a stored retention policy (legal holds are
 * skipped). A workspace with no policy is untouched.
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
    try {
      runScheduledWorkspacePurges(ctx.repo, { masterKey: ctx.config.masterKey ?? null }, new Date(), logger);
    } catch (error) {
      logger.error?.("scheduled workspace purge aborted", {
        error: error instanceof Error ? error.message : String(error),
      });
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
