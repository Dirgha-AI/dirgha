/**
 * Durable fleet update state: which version each member runs, persisted as
 * plain JSON.
 *
 * Saves are atomic: the JSON is written to a temp file in the target
 * directory, fsynced, and only then renamed over the target. A crash or a
 * failed write can never leave a half-written state file, and a load always
 * validates before returning. Nothing here contacts a member or a network.
 */
export declare const FLEET_UPDATE_STATE_SCHEMA: "dirgha.lab.fleet-update-state/1";
export interface FleetUpdateStateMember {
    readonly member_id: string;
    readonly workcell_id: string;
    readonly version: string;
    readonly release_id: string;
    readonly applied_at: string;
}
export interface FleetUpdateState {
    readonly schema: typeof FLEET_UPDATE_STATE_SCHEMA;
    readonly state_id: string;
    readonly updated_at: string;
    readonly members: readonly FleetUpdateStateMember[];
}
export interface FleetUpdateStateOptions {
    readonly state_id?: string;
    readonly updated_at?: string;
}
/** Deterministic default timestamp for generated update states. */
export declare const DEFAULT_FLEET_UPDATE_STATE_UPDATED_AT: "1970-01-01T00:00:00.000Z";
/** Validate structure, every member, and member/workcell uniqueness. */
export declare function validateFleetUpdateState(raw: unknown): string[];
/**
 * Create an update state only after every member and uniqueness constraint
 * passes. Members are stored sorted by member ID. The state ID defaults to a
 * hash of the members, and `updated_at` defaults to the epoch so the same
 * input always produces the same state.
 */
export declare function createFleetUpdateState(members?: readonly FleetUpdateStateMember[], options?: FleetUpdateStateOptions): FleetUpdateState;
/**
 * Atomically persist an update state: validate, write a temp file beside the
 * target, fsync it, then rename over the target. On any failure the temp file
 * is removed and the previous target file is untouched.
 */
export declare function saveFleetUpdateState(path: string, state: FleetUpdateState): void;
/** Read and validate an update state. Corrupt JSON or an invalid state is refused, never returned. */
export declare function loadFleetUpdateState(path: string): FleetUpdateState;
/**
 * Disaster recovery: validate a backup state completely, then atomically
 * replace the target. A corrupt or invalid backup is refused before the target
 * is opened, so the target file is left exactly as it was.
 */
export declare function restoreFleetUpdateState(backupPath: string, targetPath: string): FleetUpdateState;
