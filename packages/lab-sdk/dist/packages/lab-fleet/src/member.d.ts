/** Fleet member contracts and structural validation. */
export interface FleetMemberDriver {
    readonly instrument_id: string;
    readonly kind: string;
}
export interface FleetMember {
    readonly member_id: string;
    readonly workcell_id: string;
    readonly site: string;
    readonly software_version: string;
    readonly drivers: readonly FleetMemberDriver[];
    readonly registered_at: string;
}
/**
 * Validate one member. Drivers must be non-empty and unique by instrument ID
 * within the member; duplicate instruments would double-count health and
 * calibration evidence.
 */
export declare function validateFleetMember(raw: unknown): string[];
