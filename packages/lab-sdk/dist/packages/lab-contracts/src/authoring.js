/**
 * Protocol authoring v2 contracts: typed parameters with units, preconditions,
 * stop conditions, and fail-closed runtime validation.
 *
 * The authoring document is JSON (schema
 * `dirgha.lab.protocol-authoring/1`). It lowers deterministically to the frozen
 * `dirgha.lab.protocol/1` contract; typed quantities are converted to base
 * units (`volume` -> uL, `temperature` -> C, `time` -> s).
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { LAB_RISK_LEVELS } from "./index.js";
export const LAB_PROTOCOL_AUTHORING_SCHEMA = "dirgha.lab.protocol-authoring/1";
export const COMPILED_PROTOCOL_V2_SCHEMA = "dirgha.lab.compiled-protocol/2";
export const QUANTITY_TYPES = ["volume", "temperature", "time"];
export const PARAMETER_TYPES = ["number", "string", "boolean", ...QUANTITY_TYPES];
export const QUANTITY_BASE_UNITS = {
    volume: "uL",
    temperature: "C",
    time: "s",
};
export const QUANTITY_UNITS = {
    volume: ["nL", "uL", "mL", "L"],
    temperature: ["C", "K", "F"],
    time: ["ms", "s", "min", "h"],
};
const VOLUME_FACTORS = {
    nL: 0.001,
    uL: 1,
    mL: 1000,
    L: 1_000_000,
};
const TIME_FACTORS = {
    ms: 0.001,
    s: 1,
    min: 60,
    h: 3600,
};
/** Normalize conversion output so deterministic compilation never emits -0 or float noise. */
function normalizeNumber(value) {
    if (!Number.isFinite(value))
        return Number.NaN;
    const rounded = Number(value.toPrecision(12));
    return Object.is(rounded, -0) ? 0 : rounded;
}
/** Return the dimension a unit token belongs to, or null when unknown. */
export function unitDimension(unit) {
    for (const type of QUANTITY_TYPES) {
        if (QUANTITY_UNITS[type].includes(unit))
            return type;
    }
    return null;
}
export function isValidUnit(type, unit) {
    return QUANTITY_UNITS[type].includes(unit);
}
/**
 * Convert a finite quantity to the base unit for its dimension. Returns null
 * for unknown units, mismatched dimensions, or non-finite values.
 */
export function toBaseUnit(type, value, unit) {
    if (!Number.isFinite(value))
        return null;
    if (!isValidUnit(type, unit))
        return null;
    let converted;
    if (type === "volume")
        converted = value * (VOLUME_FACTORS[unit] ?? Number.NaN);
    else if (type === "time")
        converted = value * (TIME_FACTORS[unit] ?? Number.NaN);
    else if (unit === "C")
        converted = value;
    else if (unit === "K")
        converted = value - 273.15;
    else if (unit === "F")
        converted = ((value - 32) * 5) / 9;
    else
        return null;
    if (!Number.isFinite(converted))
        return null;
    return normalizeNumber(converted);
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}
function isStringArray(value) {
    return Array.isArray(value) && value.every(isNonEmptyString);
}
function hasOwn(record, key) {
    return Object.prototype.hasOwnProperty.call(record, key);
}
function allowedKeys(record, allowed, path, errors) {
    const permitted = new Set(allowed);
    for (const key of Object.keys(record).sort()) {
        if (!permitted.has(key))
            errors.push(`UNKNOWN_FIELD: ${path}.${key} is not allowed`);
    }
}
function validateLiteral(value, path, errors, ancestors, rejectExpressions) {
    if (value === null || typeof value === "string" || typeof value === "boolean")
        return;
    if (typeof value === "number") {
        if (!Number.isFinite(value))
            errors.push(`INVALID_PARAMETER_VALUE: ${path} must contain only finite numbers`);
        return;
    }
    if (typeof value !== "object") {
        errors.push(`INVALID_PARAMETER_VALUE: ${path} contains a non-JSON value`);
        return;
    }
    if (ancestors.has(value)) {
        errors.push(`INVALID_PARAMETER_VALUE: ${path} must not contain cycles`);
        return;
    }
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index += 1) {
                if (!hasOwn(value, String(index))) {
                    errors.push(`INVALID_PARAMETER_VALUE: ${path}[${index}] is a sparse array entry`);
                    continue;
                }
                validateLiteral(value[index], `${path}[${index}]`, errors, ancestors, rejectExpressions);
            }
            return;
        }
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
            errors.push(`INVALID_PARAMETER_VALUE: ${path} must contain only plain JSON objects`);
            return;
        }
        const record = value;
        if (rejectExpressions && (hasOwn(record, "$ref") || hasOwn(record, "$quantity"))) {
            errors.push(`NESTED_PARAMETER_EXPRESSION: ${path} may only use $ref or $quantity at the top level of a step parameter`);
            return;
        }
        for (const key of Object.keys(record).sort()) {
            validateLiteral(record[key], `${path}.${key}`, errors, ancestors, rejectExpressions);
        }
    }
    finally {
        ancestors.delete(value);
    }
}
function validateQuantityObject(raw, path, errors) {
    if (!isRecord(raw)) {
        errors.push(`INVALID_QUANTITY: ${path} must be an object with type, value, and unit`);
        return null;
    }
    allowedKeys(raw, ["type", "value", "unit"], path, errors);
    let valid = true;
    if (!QUANTITY_TYPES.includes(raw.type)) {
        errors.push(`INVALID_QUANTITY: ${path}.type must be one of ${QUANTITY_TYPES.join(", ")}`);
        valid = false;
    }
    if (!isFiniteNumber(raw.value)) {
        errors.push(`INVALID_QUANTITY: ${path}.value must be a finite number`);
        valid = false;
    }
    if (!isNonEmptyString(raw.unit)) {
        errors.push(`UNKNOWN_UNIT: ${path}.unit must be a non-empty unit string`);
        valid = false;
    }
    if (!valid)
        return null;
    const type = raw.type;
    const unit = raw.unit;
    const dimension = unitDimension(unit);
    if (dimension === null) {
        errors.push(`UNKNOWN_UNIT: ${path}.unit "${unit}" is not valid for ${type} (allowed: ${QUANTITY_UNITS[type].join(", ")})`);
        return null;
    }
    if (dimension !== type) {
        errors.push(`UNIT_MISMATCH: ${path}.unit "${unit}" is a ${dimension} unit, not ${type}`);
        return null;
    }
    return { type, value: raw.value, unit };
}
function validateParameterDeclaration(raw, path, errors) {
    if (!isRecord(raw)) {
        errors.push(`INVALID_PARAMETER_DECLARATION: ${path} must be an object`);
        return;
    }
    allowedKeys(raw, ["type", "value", "unit", "min", "max", "enum"], path, errors);
    if (!PARAMETER_TYPES.includes(raw.type)) {
        errors.push(`UNKNOWN_PARAMETER_TYPE: ${path}.type must be one of ${PARAMETER_TYPES.join(", ")}`);
        return;
    }
    const type = raw.type;
    const isQuantity = QUANTITY_TYPES.includes(type);
    if (isQuantity) {
        if (raw.unit === undefined) {
            errors.push(`UNKNOWN_UNIT: ${path}.unit is required for ${type} parameters`);
        }
        else if (!isNonEmptyString(raw.unit)) {
            errors.push(`UNKNOWN_UNIT: ${path}.unit must be a non-empty string`);
        }
        else {
            const dimension = unitDimension(raw.unit);
            if (dimension === null) {
                errors.push(`UNKNOWN_UNIT: ${path}.unit "${raw.unit}" is not valid for ${type} (allowed: ${QUANTITY_UNITS[type].join(", ")})`);
            }
            else if (dimension !== type) {
                errors.push(`UNIT_MISMATCH: ${path}.unit "${raw.unit}" is a ${dimension} unit, not ${type}`);
            }
        }
        if (raw.enum !== undefined)
            errors.push(`ENUM_NOT_ALLOWED: ${path}.enum is not allowed for ${type} parameters`);
    }
    else {
        if (raw.unit !== undefined)
            errors.push(`UNIT_NOT_ALLOWED: ${path}.unit is not allowed for ${type} parameters`);
    }
    const valueValid = type === "number" || isQuantity
        ? isFiniteNumber(raw.value)
        : type === "string"
            ? typeof raw.value === "string"
            : typeof raw.value === "boolean";
    if (!valueValid) {
        const expected = type === "string" ? "a string" : type === "boolean" ? "a boolean" : "a finite number";
        errors.push(`INVALID_PARAMETER_VALUE: ${path}.value must be ${expected}`);
    }
    const supportsBounds = type === "number" || isQuantity;
    if (!supportsBounds && (raw.min !== undefined || raw.max !== undefined)) {
        errors.push(`BOUNDS_NOT_ALLOWED: ${path}.min/max are only allowed for numeric or quantity parameters`);
    }
    if (supportsBounds) {
        let min;
        let max;
        for (const bound of ["min", "max"]) {
            const value = raw[bound];
            if (value === undefined)
                continue;
            if (!isFiniteNumber(value)) {
                errors.push(`INVALID_PARAMETER_BOUND: ${path}.${bound} must be a finite number`);
            }
            else if (bound === "min")
                min = value;
            else
                max = value;
        }
        if (min !== undefined && max !== undefined && min > max) {
            errors.push(`INVALID_PARAMETER_BOUND: ${path} has min greater than max`);
        }
        if (valueValid && isFiniteNumber(raw.value)) {
            if (min !== undefined && raw.value < min) {
                errors.push(`PARAMETER_OUT_OF_RANGE: ${path}.value is below minimum ${min}`);
            }
            if (max !== undefined && raw.value > max) {
                errors.push(`PARAMETER_OUT_OF_RANGE: ${path}.value is above maximum ${max}`);
            }
        }
    }
    if (raw.enum !== undefined && !isQuantity) {
        if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
            errors.push(`INVALID_PARAMETER_ENUM: ${path}.enum must be a non-empty array`);
        }
        else {
            const enumTypeMatches = raw.enum.every((entry) => type === "number" ? isFiniteNumber(entry) : type === "string" ? typeof entry === "string" : typeof entry === "boolean");
            if (!enumTypeMatches) {
                errors.push(`INVALID_PARAMETER_ENUM: ${path}.enum entries must match ${type}`);
            }
            else if (valueValid && !raw.enum.includes(raw.value)) {
                errors.push(`INVALID_PARAMETER_ENUM: ${path}.value is not listed in enum`);
            }
        }
    }
}
function validateStepParameterValue(raw, path, declarations, errors) {
    if (isRecord(raw) && (hasOwn(raw, "$ref") || hasOwn(raw, "$quantity"))) {
        const hasRef = hasOwn(raw, "$ref");
        const hasQuantity = hasOwn(raw, "$quantity");
        if (hasRef && hasQuantity) {
            errors.push(`AMBIGUOUS_PARAMETER_VALUE: ${path} must not combine $ref and $quantity`);
            return;
        }
        const keys = Object.keys(raw);
        if (keys.length !== 1) {
            errors.push(`AMBIGUOUS_PARAMETER_VALUE: ${path} mixes a parameter expression with literal fields`);
            return;
        }
        if (hasRef) {
            if (!isNonEmptyString(raw.$ref)) {
                errors.push(`INVALID_PARAMETER_REFERENCE: ${path}.$ref must be a non-empty string`);
            }
            else if (!hasOwn(declarations, raw.$ref)) {
                errors.push(`UNKNOWN_PARAMETER_REF: ${path} references unknown parameter "${raw.$ref}"`);
            }
            return;
        }
        validateQuantityObject(raw.$quantity, `${path}.$quantity`, errors);
        return;
    }
    validateLiteral(raw, path, errors, new Set(), true);
}
/**
 * Validate a protocol authoring document. Every diagnostic starts with a
 * stable named code; malformed input never throws.
 */
export function validateProtocolAuthoring(raw) {
    try {
        if (!isRecord(raw))
            return ["INVALID_AUTHORING: protocol authoring document must be an object"];
        const errors = [];
        allowedKeys(raw, ["schema", "protocol_id", "version", "name", "parameters", "preconditions", "steps", "hazards", "stop_conditions", "metadata"], "authoring", errors);
        if (raw.schema !== LAB_PROTOCOL_AUTHORING_SCHEMA) {
            errors.push(`INVALID_SCHEMA: schema must be ${LAB_PROTOCOL_AUTHORING_SCHEMA}`);
        }
        for (const field of ["protocol_id", "version", "name"]) {
            if (!isNonEmptyString(raw[field]))
                errors.push(`INVALID_AUTHORING: ${field} must be a non-empty string`);
        }
        let declarations = {};
        if (!isRecord(raw.parameters)) {
            errors.push("INVALID_PARAMETER_DECLARATION: parameters must be an object");
        }
        else {
            declarations = raw.parameters;
            for (const name of Object.keys(declarations).sort()) {
                if (!isNonEmptyString(name)) {
                    errors.push("INVALID_PARAMETER_DECLARATION: parameter names must be non-empty strings");
                    continue;
                }
                validateParameterDeclaration(declarations[name], `parameters.${name}`, errors);
            }
        }
        if (!isStringArray(raw.preconditions) || raw.preconditions.length === 0) {
            errors.push("INVALID_PRECONDITIONS: preconditions must be a non-empty array of non-empty strings");
        }
        if (!Array.isArray(raw.hazards) || raw.hazards.length === 0 || raw.hazards.some((hazard) => !LAB_RISK_LEVELS.includes(hazard))) {
            errors.push("INVALID_HAZARDS: hazards must be a non-empty array of known risk levels");
        }
        if (!isStringArray(raw.stop_conditions) || raw.stop_conditions.length === 0) {
            errors.push("INVALID_STOP_CONDITIONS: stop_conditions must be a non-empty array of non-empty strings");
        }
        if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
            errors.push("INVALID_STEPS: steps must be a non-empty array");
        }
        else {
            const ids = new Set();
            raw.steps.forEach((step, index) => {
                const path = `steps[${index}]`;
                if (!isRecord(step)) {
                    errors.push(`INVALID_STEP: ${path} must be an object`);
                    return;
                }
                allowedKeys(step, ["id", "action", "instrument", "parameters", "preconditions", "postconditions", "max_duration_s", "hazard"], path, errors);
                if (!isNonEmptyString(step.id)) {
                    errors.push(`INVALID_STEP: ${path}.id must be a non-empty string`);
                }
                else if (ids.has(step.id)) {
                    errors.push(`DUPLICATE_STEP_ID: ${path}.id "${step.id}" is not unique`);
                }
                else {
                    ids.add(step.id);
                }
                if (!isNonEmptyString(step.action))
                    errors.push(`INVALID_STEP: ${path}.action must be a non-empty string`);
                if (step.instrument !== undefined && !isNonEmptyString(step.instrument)) {
                    errors.push(`INVALID_STEP: ${path}.instrument must be a non-empty string`);
                }
                if (!isRecord(step.parameters)) {
                    errors.push(`INVALID_STEP: ${path}.parameters must be an object`);
                }
                else {
                    for (const name of Object.keys(step.parameters).sort()) {
                        validateStepParameterValue(step.parameters[name], `${path}.parameters.${name}`, declarations, errors);
                    }
                }
                if (step.preconditions !== undefined && !isStringArray(step.preconditions)) {
                    errors.push(`INVALID_STEP: ${path}.preconditions must be an array of non-empty strings`);
                }
                if (step.postconditions !== undefined && !isStringArray(step.postconditions)) {
                    errors.push(`INVALID_STEP: ${path}.postconditions must be an array of non-empty strings`);
                }
                if (step.max_duration_s !== undefined && (!isFiniteNumber(step.max_duration_s) || !Number.isInteger(step.max_duration_s) || step.max_duration_s <= 0)) {
                    errors.push(`INVALID_STEP: ${path}.max_duration_s must be a positive integer`);
                }
                if (step.hazard !== undefined && !LAB_RISK_LEVELS.includes(step.hazard)) {
                    errors.push(`INVALID_STEP: ${path}.hazard is unknown`);
                }
            });
        }
        if (raw.metadata !== undefined) {
            if (!isRecord(raw.metadata)) {
                errors.push("INVALID_AUTHORING: metadata must be an object");
            }
            else {
                validateLiteral(raw.metadata, "metadata", errors, new Set(), false);
            }
        }
        return errors;
    }
    catch (error) {
        return [`INVALID_AUTHORING: ${error instanceof Error ? error.message : String(error)}`];
    }
}
