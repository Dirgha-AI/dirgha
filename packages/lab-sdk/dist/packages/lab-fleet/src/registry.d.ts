/**
 * Immutable fleet registry: validated members with unique member and workcell
 * identities. Mutations return a new registry and never change the input.
 */
import { type FleetNow } from "./internal.js";
import { type FleetMember } from "./member.js";
export declare const FLEET_REGISTRY_SCHEMA: "dirgha.lab.fleet-registry/1";
export interface FleetRegistry {
    readonly schema: typeof FLEET_REGISTRY_SCHEMA;
    readonly registry_id: string;
    readonly updated_at: string;
    readonly members: readonly FleetMember[];
}
export interface FleetRegistryOptions {
    readonly registry_id?: string;
    readonly updated_at?: string;
}
/** Deterministic default timestamp for generated registries. */
export declare const DEFAULT_FLEET_REGISTRY_UPDATED_AT: "1970-01-01T00:00:00.000Z";
/** Validate structure, every member, and both fleet-wide uniqueness rules. */
export declare function validateFleetRegistry(raw: unknown): string[];
/**
 * Create a registry only after every member and uniqueness constraint passes.
 * Members are stored sorted by member ID. The registry ID defaults to a hash of
 * the members, and `updated_at` defaults to the epoch for reproducibility.
 */
export declare function createFleetRegistry(members?: readonly FleetMember[], options?: FleetRegistryOptions): FleetRegistry;
/** Add one member and stamp `updated_at` from the injected clock. */
export declare function addFleetMember(registry: FleetRegistry, member: FleetMember, now: FleetNow): FleetRegistry;
/** Remove one member by ID and stamp `updated_at` from the injected clock. */
export declare function removeFleetMember(registry: FleetRegistry, member_id: string, now: FleetNow): FleetRegistry;
