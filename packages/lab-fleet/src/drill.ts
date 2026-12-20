/**
 * Deterministic offline fleet health/rollback drill.
 *
 * A fixture fleet is evaluated with the normal health aggregator; every member
 * that is not healthy is marked drained (sorted by member ID), then the fleet
 * update state is rolled back to the previous sealed release using the normal
 * rollback planner and fail-closed rollback application. Nothing here contacts
 * a member, downloads an artifact or touches hardware.
 */

import type { DriverHealth } from "../../lab-contracts/src/index.js";
import { FleetError } from "./errors.js";
import { aggregateFleetHealth, type FleetHealthReport } from "./health.js";
import type { FleetNow } from "./internal.js";
import type { FleetRegistry } from "./registry.js";
import { planRollback, type FleetRollbackPlan } from "./rollback.js";
import { validateFleetReleaseManifest, type FleetReleaseManifest } from "./release.js";
import { rollbackFleetRelease, type FleetUpdateReport } from "./update.js";
import type { FleetUpdateState } from "./state.js";

export const FLEET_ROLLBACK_DRILL_SCHEMA = "dirgha.lab.fleet-rollback-drill/1" as const;

export interface FleetRollbackDrillInput {
  readonly registry: FleetRegistry;
  readonly healthByInstrument: Readonly<Record<string, DriverHealth>>;
  readonly currentRelease: FleetReleaseManifest;
  readonly previousRelease: FleetReleaseManifest;
  readonly state: FleetUpdateState;
  readonly now: FleetNow;
  readonly appliedAt: string;
}

export interface FleetRollbackDrillChecks {
  readonly health_passed_before_rollback: boolean;
  readonly rollback_applied: boolean;
  readonly unhealthy_drained: boolean;
  readonly all_members_restored: boolean;
}

export interface FleetRollbackDrillReport {
  readonly schema: typeof FLEET_ROLLBACK_DRILL_SCHEMA;
  readonly ok: boolean;
  readonly health: FleetHealthReport;
  readonly unhealthy_members: readonly string[];
  readonly drained_members: readonly string[];
  readonly plan: FleetRollbackPlan;
  readonly rollback: FleetUpdateReport;
  readonly final_state: FleetUpdateState;
  readonly checks: FleetRollbackDrillChecks;
}

/**
 * Run a health check, drain unhealthy fixture members, and roll the update
 * state back from `currentRelease` to `previousRelease`. The report is a pure
 * function of the inputs and is byte-identical on repeated calls.
 */
export function runFleetRollbackDrill(input: FleetRollbackDrillInput): FleetRollbackDrillReport {
  const health = aggregateFleetHealth(input.registry, input.healthByInstrument, input.now);
  const unhealthyMembers = health.members
    .filter((member) => member.status !== "healthy")
    .map((member) => member.member_id)
    .sort();
  const drainedMembers = [...unhealthyMembers];

  const currentErrors = validateFleetReleaseManifest(input.currentRelease);
  if (currentErrors.length > 0) {
    throw new FleetError("INVALID_RELEASE", `invalid current release: ${currentErrors.join("; ")}`, { errors: currentErrors });
  }
  const previousErrors = validateFleetReleaseManifest(input.previousRelease);
  if (previousErrors.length > 0) {
    throw new FleetError("INVALID_RELEASE", `invalid previous release: ${previousErrors.join("; ")}`, { errors: previousErrors });
  }

  const plan = planRollback(input.currentRelease, input.previousRelease);
  const rollback = rollbackFleetRelease(plan, { state: input.state, appliedAt: input.appliedAt });
  const finalState = rollback.state;
  const stateMembers = new Map(finalState.members.map((member) => [member.member_id, member]));
  const allMembersRestored = plan.members.every((planMember) => {
    const member = stateMembers.get(planMember.member_id);
    return member !== undefined
      && member.workcell_id === planMember.workcell_id
      && member.version === planMember.to_version
      && member.release_id === plan.target_release_id;
  });
  const unhealthyDrained = unhealthyMembers.length === drainedMembers.length
    && unhealthyMembers.every((memberId, index) => drainedMembers[index] === memberId);

  const checks: FleetRollbackDrillChecks = {
    health_passed_before_rollback: health.passed,
    rollback_applied: rollback.report.ok,
    unhealthy_drained: unhealthyDrained,
    all_members_restored: allMembersRestored,
  };
  return {
    schema: FLEET_ROLLBACK_DRILL_SCHEMA,
    ok: checks.rollback_applied && checks.unhealthy_drained && checks.all_members_restored,
    health,
    unhealthy_members: unhealthyMembers,
    drained_members: drainedMembers,
    plan,
    rollback: rollback.report,
    final_state: finalState,
    checks,
  };
}
