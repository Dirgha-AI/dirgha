/** Compiled-protocol contracts shared by the compiler, simulator and runtime. */
import { LAB_ACTION_EFFECTS, LAB_RISK_LEVELS, } from "./index.js";
export const COMPILED_PROTOCOL_SCHEMA = "dirgha.lab.compiled-protocol/1";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isStringArray(value) {
    return Array.isArray(value) && value.every(isNonEmptyString);
}
export function validateCompiledProtocol(raw) {
    const errors = [];
    if (!isRecord(raw))
        return ["compiled protocol must be an object"];
    if (raw.schema !== COMPILED_PROTOCOL_SCHEMA)
        errors.push(`schema must be ${COMPILED_PROTOCOL_SCHEMA}`);
    if (!isRecord(raw.source)) {
        errors.push("source must be an object");
    }
    else {
        if (!isNonEmptyString(raw.source.protocol_id))
            errors.push("source.protocol_id must be a non-empty string");
        if (!isNonEmptyString(raw.source.version))
            errors.push("source.version must be a non-empty string");
        if (typeof raw.source.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.source.sha256))
            errors.push("source.sha256 must be lowercase sha256 hex");
    }
    if (!Array.isArray(raw.actions) || raw.actions.length === 0) {
        errors.push("actions must be a non-empty array");
    }
    else {
        const ids = new Set();
        raw.actions.forEach((action, index) => {
            const path = `actions[${index}]`;
            if (!isRecord(action)) {
                errors.push(`${path} must be an object`);
                return;
            }
            if (!isNonEmptyString(action.id))
                errors.push(`${path}.id must be a non-empty string`);
            else if (ids.has(action.id))
                errors.push(`${path}.id must be unique`);
            else
                ids.add(action.id);
            if (!isNonEmptyString(action.capability))
                errors.push(`${path}.capability must be a non-empty string`);
            if (!isNonEmptyString(action.instrument_id))
                errors.push(`${path}.instrument_id must be a non-empty string`);
            if (!isRecord(action.parameters))
                errors.push(`${path}.parameters must be an object`);
            if (!LAB_ACTION_EFFECTS.includes(action.effect))
                errors.push(`${path}.effect is unknown`);
            if (!LAB_RISK_LEVELS.includes(action.risk))
                errors.push(`${path}.risk is unknown`);
            if (typeof action.reversible !== "boolean")
                errors.push(`${path}.reversible must be boolean`);
            if (!isStringArray(action.preconditions))
                errors.push(`${path}.preconditions must be a string array`);
            if (action.max_duration_s !== undefined && (!Number.isInteger(action.max_duration_s) || Number(action.max_duration_s) <= 0))
                errors.push(`${path}.max_duration_s must be a positive integer`);
            if (action.effect === "physical" && action.risk === "low")
                errors.push(`${path}.physical actions require moderate or higher risk`);
        });
    }
    if (!isStringArray(raw.required_instruments) || raw.required_instruments.length === 0)
        errors.push("required_instruments must be a non-empty string array");
    if (typeof raw.estimated_duration_s !== "number" || !Number.isFinite(raw.estimated_duration_s) || raw.estimated_duration_s < 0)
        errors.push("estimated_duration_s must be a non-negative number");
    if (!isStringArray(raw.warnings))
        errors.push("warnings must be a string array");
    return errors;
}
