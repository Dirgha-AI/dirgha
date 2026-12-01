/**
 * Seats: the entitlement table and the arithmetic over real rows.
 *
 * The limit itself is data — `workspace_plans.seats`, written from this table
 * when a plan row is created or upgraded — so a workspace whose plan changed
 * answers with its new limit without a deploy. What is used is counted from
 * `workspace_members` and live invites, never from a cached number.
 */

import type { Repository } from "../db/repository.ts";

/** Seats included in each plan. The one place a plan's entitlement is stated. */
const PLAN_SEATS: Record<string, number> = {
  community: 5,
  pilot: 10,
  team: 25,
  /** No real team approaches this; an unlimited tier needs no special casing. */
  enterprise: 1_000_000,
};

/** Unknown plans get the community entitlement rather than an unlimited tier. */
export function seatLimitForPlan(plan: string): number {
  return PLAN_SEATS[plan] ?? (PLAN_SEATS.community as number);
}

export interface SeatSummary {
  limit: number;
  used: number;
  pending: number;
  available: number;
  plan: string;
}

export function seatSummary(
  repo: Repository,
  workspaceId: string,
  nowIso: string,
  selfHostedSeatLimit: number | null = null,
): SeatSummary {
  const plan = repo.ensureWorkspacePlan(workspaceId, nowIso);
  const used = repo.countMembers(workspaceId);
  const pending = repo.countPendingInvites(workspaceId, nowIso);
  const limit = plan.plan === "community" && selfHostedSeatLimit !== null ? selfHostedSeatLimit : plan.seats;
  return {
    limit,
    used,
    pending,
    available: Math.max(limit - used - pending, 0),
    plan: plan.plan,
  };
}
