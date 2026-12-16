/** Internal validation and snapshot helpers shared by the operations stores. */
import { LabOpsError } from "./errors.js";
export function requireNonEmptyString(value, field) {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw new LabOpsError("INVALID_INPUT", `${field} must be a non-empty string`, { field });
    }
}
export function requireFiniteNumber(value, field) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new LabOpsError("INVALID_INPUT", `${field} must be a finite number`, { field });
    }
}
export function requireNonNegativeQuantity(value, field) {
    requireFiniteNumber(value, field);
    if (value < 0)
        throw new LabOpsError("INVALID_INPUT", `${field} must be non-negative`, { field });
}
export function requirePositiveQuantity(value, field) {
    requireFiniteNumber(value, field);
    if (value <= 0)
        throw new LabOpsError("INVALID_INPUT", `${field} must be greater than zero`, { field });
}
export function timestampMs(value, field) {
    if (typeof value !== "string" || value.trim().length === 0 || Number.isNaN(Date.parse(value))) {
        throw new LabOpsError("INVALID_INPUT", `${field} must be a valid timestamp`, { field });
    }
    return Date.parse(value);
}
export function nowMs(value = Date.now()) {
    if (value instanceof Date) {
        requireFiniteNumber(value.getTime(), "now");
        return value.getTime();
    }
    if (typeof value === "number") {
        requireFiniteNumber(value, "now");
        return value;
    }
    return timestampMs(value, "now");
}
export function snapshot(value) {
    return structuredClone(value);
}
export function compareStrings(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}
