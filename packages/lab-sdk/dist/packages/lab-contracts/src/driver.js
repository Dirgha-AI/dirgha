/** Vendor-neutral lab driver and operations contracts. */
export const DRIVER_MODES = ["simulation", "shadow", "supervised", "autonomous"];
export const CALIBRATION_STATUSES = ["valid", "expired", "missing", "invalid"];
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isTimestamp(value) {
    return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}
export function validateDriverIdentity(raw) {
    if (!isRecord(raw))
        return ["driver identity must be an object"];
    const errors = [];
    if (!isNonEmptyString(raw.instrument_id))
        errors.push("instrument_id must be a non-empty string");
    if (!isNonEmptyString(raw.kind))
        errors.push("kind must be a non-empty string");
    for (const field of ["firmware", "model", "serial"]) {
        if (raw[field] !== undefined && !isNonEmptyString(raw[field]))
            errors.push(`${field} must be a non-empty string`);
    }
    return errors;
}
export function validateDriverHealth(raw) {
    if (!isRecord(raw))
        return ["driver health must be an object"];
    const errors = [];
    if (!["healthy", "degraded", "unavailable", "unknown"].includes(String(raw.state)))
        errors.push("state is unknown");
    if (!isTimestamp(raw.checked_at))
        errors.push("checked_at must be an ISO timestamp");
    if (!isNonEmptyString(raw.message))
        errors.push("message must be a non-empty string");
    return errors;
}
export function validateCalibrationRecord(raw) {
    if (!isRecord(raw))
        return ["calibration record must be an object"];
    const errors = [];
    if (!isNonEmptyString(raw.instrument_id))
        errors.push("instrument_id must be a non-empty string");
    if (!CALIBRATION_STATUSES.includes(raw.status))
        errors.push("status is unknown");
    for (const field of ["calibrated_at", "valid_until"]) {
        if (raw[field] !== undefined && !isTimestamp(raw[field]))
            errors.push(`${field} must be an ISO timestamp`);
    }
    if (raw.evidence_sha256 !== undefined && (typeof raw.evidence_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.evidence_sha256))) {
        errors.push("evidence_sha256 must be lowercase sha256 hex");
    }
    return errors;
}
