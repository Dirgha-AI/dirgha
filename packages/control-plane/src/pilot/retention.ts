/**
 * Pilot retention: when a finished pilot stops being kept.
 *
 * A closed pilot is not deleted on a timer. The only path is an explicit
 * admin action that first reports how many rows the configured window covers
 * and then deletes at most one batch under that exact cutoff. The whole
 * record goes (proposal, approvals, checklist and its audit trail), so the
 * caller is told that up front rather than discovering it afterwards.
 *
 * `DIRGHA_PILOT_RETENTION_DAYS` (default 365) is the window after the last
 * stage change before a `closed` request becomes eligible. Open requests —
 * including an abandoned `intake` — are never eligible, however old they are:
 * only the requester can close a record, and silence is not consent.
 */

export const DAY_MS = 86_400_000;

/** A window longer than this is a configuration mistake, not a policy. */
export const RETENTION_MAX_DAYS = 3_650;

/** Rows removed by one purge call; the caller repeats until `remaining` is 0. */
export const RETENTION_BATCH_LIMIT = 500;

/** The instant at or before which a closed request is eligible for deletion. */
export function retentionCutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Strict ISO-8601 parse. `Date.parse` alone accepts things like `2026` and
 * silently rolls `2026-02-31` into March, so the shape is checked first and a
 * date-only value must round-trip through UTC. A value without a zone is read
 * as UTC, never as the host's local time: two servers must agree on a range.
 */
export function parseIsoInstant(value: string): number | null {
  const trimmed = value.trim();
  if (!ISO_INSTANT.test(trimmed)) return null;
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed);
  const iso = trimmed.length === 10 ? `${trimmed}T00:00:00.000Z` : hasZone ? trimmed : `${trimmed}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  if (trimmed.length === 10 && new Date(ms).toISOString().slice(0, 10) !== trimmed) return null;
  return ms;
}
