/**
 * Deterministic fleet health aggregation.
 *
 * Member status is the worst instrument state with the precedence
 * unavailable > degraded > unknown > healthy. A member is healthy only when
 * every one of its instruments reports healthy; missing, malformed or
 * future-dated health is unknown and never counted healthy.
 */
import { validateDriverHealth } from "../../lab-contracts/src/index.js";
import { FleetError } from "./errors.js";
import { compareStrings, isRecord, nowMs } from "./internal.js";
import { validateFleetRegistry } from "./registry.js";
export const FLEET_HEALTH_SCHEMA = "dirgha.lab.fleet-health/1";
function classifyHealth(raw, now) {
    if (!isRecord(raw))
        return { state: "unknown", checked_at: null };
    const checkedAt = typeof raw.checked_at === "string" && !Number.isNaN(Date.parse(raw.checked_at)) ? raw.checked_at : null;
    const errors = validateDriverHealth(raw);
    if (errors.length > 0)
        return { state: "unknown", checked_at: checkedAt };
    // A check cannot have happened after the evaluation instant; refuse to trust it.
    if (checkedAt === null || Date.parse(checkedAt) > now)
        return { state: "unknown", checked_at: checkedAt };
    return { state: raw.state, checked_at: checkedAt };
}
function aggregateState(states) {
    if (states.includes("unavailable"))
        return "unavailable";
    if (states.includes("degraded"))
        return "degraded";
    if (states.length === 0 || states.includes("unknown"))
        return "unknown";
    return "healthy";
}
/**
 * Aggregate per-instrument driver health into a member-level fleet report.
 * Health entries for instruments outside the registry are ignored. The report
 * passes only when every member is healthy; an empty fleet passes vacuously.
 */
export function aggregateFleetHealth(registry, healthByInstrument, now) {
    const registryErrors = validateFleetRegistry(registry);
    if (registryErrors.length > 0) {
        throw new FleetError("INVALID_REGISTRY", `Invalid fleet registry: ${registryErrors.join("; ")}`, { errors: registryErrors });
    }
    if (!isRecord(healthByInstrument)) {
        throw new FleetError("INVALID_INPUT", "healthByInstrument must be an object", { field: "healthByInstrument" });
    }
    const current = nowMs(now);
    const members = [...registry.members]
        .sort((left, right) => compareStrings(left.member_id, right.member_id))
        .map((member) => {
        const instruments = [...member.drivers]
            .sort((left, right) => compareStrings(left.instrument_id, right.instrument_id))
            .map((driver) => {
            const raw = Object.prototype.hasOwnProperty.call(healthByInstrument, driver.instrument_id)
                ? healthByInstrument[driver.instrument_id]
                : undefined;
            const classified = classifyHealth(raw, current);
            return { instrument_id: driver.instrument_id, state: classified.state, checked_at: classified.checked_at };
        });
        return {
            member_id: member.member_id,
            status: aggregateState(instruments.map((instrument) => instrument.state)),
            instruments,
        };
    });
    const summary = {
        members: members.length,
        healthy: members.filter((member) => member.status === "healthy").length,
        degraded: members.filter((member) => member.status === "degraded").length,
        unavailable: members.filter((member) => member.status === "unavailable").length,
        unknown: members.filter((member) => member.status === "unknown").length,
    };
    return { schema: FLEET_HEALTH_SCHEMA, passed: summary.healthy === summary.members, summary, members };
}
