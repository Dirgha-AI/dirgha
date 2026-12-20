/**
 * Local OTA bookkeeping: apply a sealed release, or a rollback plan, to the
 * fleet update state and return an auditable report.
 *
 * Applying here means updating the local state record only. No artifact is
 * downloaded, no member is contacted and no hardware is flashed; real
 * deployment remains human-gated. Every operation is fail-closed: if any
 * member is refused, the whole state is returned unchanged.
 */
import type { LabTrustStore } from "../../lab-evidence/src/trust-store.js";
import { type FleetEd25519Key, type FleetHmacKey, type SealedFleetRelease } from "./release.js";
import { type FleetRollbackPlan } from "./rollback.js";
import { type FleetUpdateState } from "./state.js";
export declare const FLEET_UPDATE_REPORT_SCHEMA: "dirgha.lab.fleet-update-report/1";
export type FleetUpdateAction = "apply" | "rollback";
export interface FleetUpdateApplied {
    readonly member_id: string;
    readonly from_version: string;
    readonly to_version: string;
}
export interface FleetUpdateRefused {
    readonly member_id: string;
    readonly reason: string;
}
export interface FleetUpdateReport {
    readonly schema: typeof FLEET_UPDATE_REPORT_SCHEMA;
    readonly ok: boolean;
    readonly release_id: string;
    readonly action: FleetUpdateAction;
    readonly applied: readonly FleetUpdateApplied[];
    readonly refused: readonly FleetUpdateRefused[];
}
export interface FleetUpdateResult {
    readonly state: FleetUpdateState;
    readonly report: FleetUpdateReport;
}
export interface FleetApplyReleaseOptions {
    readonly publicKey?: FleetEd25519Key;
    readonly trustStore?: LabTrustStore;
    readonly keyId?: string;
    readonly now?: Date | string;
    readonly allowLegacyHmac?: boolean;
    readonly hmacKey?: FleetHmacKey;
    readonly state: FleetUpdateState;
    readonly appliedAt: string;
}
export interface FleetRollbackReleaseOptions {
    readonly state: FleetUpdateState;
    readonly appliedAt: string;
}
/**
 * Verify and apply a sealed release to the update state.
 *
 * The signature is verified before the manifest is trusted (a bad seal throws
 * `INVALID_RELEASE`). Per member, an existing state entry must have the same
 * workcell and must not be downgraded (semver). Any refusal fails the whole
 * update closed: the returned state equals the input state.
 */
export declare function applyFleetRelease(sealed: SealedFleetRelease, options: FleetApplyReleaseOptions): FleetUpdateResult;
/**
 * Apply a rollback plan to the update state.
 *
 * The plan must validate, and every member's current state version and
 * workcell must equal what the plan expects, and the target must be semver-
 * lower than the expected version. Any refusal returns the state unchanged.
 */
export declare function rollbackFleetRelease(plan: FleetRollbackPlan, options: FleetRollbackReleaseOptions): FleetUpdateResult;
