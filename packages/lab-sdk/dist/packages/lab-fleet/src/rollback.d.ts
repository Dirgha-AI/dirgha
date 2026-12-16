/**
 * Deterministic rollback planning between two sealed-release manifests.
 *
 * A plan is refused unless the previous release version is strictly
 * semver-lower than the current release and both releases describe exactly the
 * same members and workcells.
 */
import { type FleetReleaseManifest } from "./release.js";
export declare const FLEET_ROLLBACK_SCHEMA: "dirgha.lab.fleet-rollback/1";
export interface FleetRollbackMember {
    readonly member_id: string;
    readonly workcell_id: string;
    readonly from_version: string;
    readonly to_version: string;
}
export interface FleetRollbackPlan {
    readonly schema: typeof FLEET_ROLLBACK_SCHEMA;
    readonly release_id: string;
    readonly target_release_id: string;
    readonly from_version: string;
    readonly to_version: string;
    readonly members: readonly FleetRollbackMember[];
}
/** Validate the rollback plan structure, semver fields and member/workcell uniqueness. */
export declare function validateFleetRollbackPlan(raw: unknown): string[];
/**
 * Plan a per-member rollback from `currentRelease` to `previousRelease`.
 * Members are sorted by ID; each member's plan moves from the current
 * release's target version to the previous release's target version.
 */
export declare function planRollback(currentRelease: FleetReleaseManifest, previousRelease: FleetReleaseManifest): FleetRollbackPlan;
