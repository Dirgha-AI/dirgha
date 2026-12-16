/**
 * Deterministic fleet health aggregation.
 *
 * Member status is the worst instrument state with the precedence
 * unavailable > degraded > unknown > healthy. A member is healthy only when
 * every one of its instruments reports healthy; missing, malformed or
 * future-dated health is unknown and never counted healthy.
 */
import { type DriverHealth } from "../../lab-contracts/src/index.js";
import { type FleetNow } from "./internal.js";
import { type FleetRegistry } from "./registry.js";
export declare const FLEET_HEALTH_SCHEMA: "dirgha.lab.fleet-health/1";
export type FleetHealthState = "healthy" | "degraded" | "unavailable" | "unknown";
export interface FleetInstrumentHealth {
    readonly instrument_id: string;
    readonly state: FleetHealthState;
    readonly checked_at: string | null;
}
export interface FleetMemberHealth {
    readonly member_id: string;
    readonly status: FleetHealthState;
    readonly instruments: readonly FleetInstrumentHealth[];
}
export interface FleetHealthSummary {
    readonly members: number;
    readonly healthy: number;
    readonly degraded: number;
    readonly unavailable: number;
    readonly unknown: number;
}
export interface FleetHealthReport {
    readonly schema: typeof FLEET_HEALTH_SCHEMA;
    readonly passed: boolean;
    readonly summary: FleetHealthSummary;
    readonly members: readonly FleetMemberHealth[];
}
/**
 * Aggregate per-instrument driver health into a member-level fleet report.
 * Health entries for instruments outside the registry are ignored. The report
 * passes only when every member is healthy; an empty fleet passes vacuously.
 */
export declare function aggregateFleetHealth(registry: FleetRegistry, healthByInstrument: Readonly<Record<string, DriverHealth>>, now: FleetNow): FleetHealthReport;
