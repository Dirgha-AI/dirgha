/**
 * Pilot metrics: counters a pilot operator can read without seeing a record.
 *
 * The endpoint is a plain JSON snapshot, not a metrics framework. Integrate
 * first (factory POLICY.md): the counting is SQLite aggregation over the pilot
 * tables that already exist, and the HTTP/identity plumbing is the control
 * plane's own. No new dependency earns its place for seven counters.
 *
 * Privacy is a shape guarantee, not a filter: this module can only emit a
 * stage, a band, a role, a delivery state and a number. There is no field a
 * contact name, an address, an org, a note or a row id could travel in.
 *
 * Two counters are per process because their source is per process:
 *   - intake rate-limit hits come from an in-memory sliding window;
 *   - audit-export runs are counted when an export succeeds.
 * Both reset when the control plane restarts. Everything else is read from the
 * database and survives a restart.
 */

import { PILOT_STAGES } from "./contract.ts";
import { DELIVERY_STATES } from "./delivery.ts";
import type { PilotMetricGroups } from "./store.ts";

export const PILOT_METRICS_SCHEMA = 1;

/** The bands `qualify.ts` can produce. Kept here so the snapshot is stable. */
export const PILOT_QUALIFICATION_BANDS = ["accept", "review", "decline"] as const;

/**
 * Roles a lifecycle actor can have. `public` is unreachable for a stage move
 * today, but it is part of the documented shape so a future self-service move
 * does not change the response contract. `unknown` covers an actor whose seat
 * was removed after the transition.
 */
export const PILOT_ACTOR_ROLES = ["owner", "admin", "approver", "viewer", "public", "unknown"] as const;

export interface PilotLiveCounters {
  intakeRateLimitHits: number;
  auditExportRuns: number;
}

export function newPilotLiveCounters(): PilotLiveCounters {
  return { intakeRateLimitHits: 0, auditExportRuns: 0 };
}

export interface PilotMetricsSnapshot {
  schemaVersion: number;
  module: "pilot";
  generatedAt: string;
  requests: {
    byStage: Record<string, number>;
  };
  qualification: {
    byBand: Record<string, number>;
  };
  stageTransitions: {
    byActorRole: Record<string, number>;
  };
  deliveryRuns: {
    byState: Record<string, number>;
  };
  gateRefusals: number;
  intake: {
    rateLimitHits: number;
  };
  auditExport: {
    runs: number;
  };
}

function zeroed<K extends string>(keys: readonly K[]): Record<string, number> {
  return Object.fromEntries(keys.map((key) => [key, 0]));
}

function addCounts(target: Record<string, number>, rows: Array<{ key: string; total: number }>): void {
  for (const row of rows) {
    // A value outside the documented vocabulary is still counted, under its
    // own label, so a schema change shows up instead of silently vanishing.
    target[row.key] = (target[row.key] ?? 0) + row.total;
  }
}

/**
 * Assemble the one response shape. Every lifecycle key is present with `0`,
 * so a dashboard can chart a missing stage rather than guess.
 */
export function buildPilotMetrics(
  groups: PilotMetricGroups,
  live: PilotLiveCounters,
  now: Date,
): PilotMetricsSnapshot {
  const byStage = zeroed(PILOT_STAGES);
  addCounts(byStage, groups.requestsByStage);
  const byBand = zeroed(PILOT_QUALIFICATION_BANDS);
  addCounts(byBand, groups.requestsByBand);
  const byActorRole = zeroed(PILOT_ACTOR_ROLES);
  addCounts(byActorRole, groups.transitionsByRole);
  const byState = zeroed(DELIVERY_STATES);
  addCounts(byState, groups.deliveryRunsByState);

  return {
    schemaVersion: PILOT_METRICS_SCHEMA,
    module: "pilot",
    generatedAt: now.toISOString(),
    requests: { byStage },
    qualification: { byBand },
    stageTransitions: { byActorRole },
    deliveryRuns: { byState },
    gateRefusals: groups.gateRefusals,
    intake: { rateLimitHits: live.intakeRateLimitHits },
    auditExport: { runs: live.auditExportRuns },
  };
}
