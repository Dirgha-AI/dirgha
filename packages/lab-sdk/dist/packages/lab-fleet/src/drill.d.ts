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
import { type FleetHealthReport } from "./health.js";
import type { FleetNow } from "./internal.js";
import type { FleetRegistry } from "./registry.js";
import { type FleetRollbackPlan } from "./rollback.js";
import { type FleetReleaseManifest } from "./release.js";
import { type FleetUpdateReport } from "./update.js";
import type { FleetUpdateState } from "./state.js";
export declare const FLEET_ROLLBACK_DRILL_SCHEMA: "dirgha.lab.fleet-rollback-drill/1";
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
export declare function runFleetRollbackDrill(input: FleetRollbackDrillInput): FleetRollbackDrillReport;
