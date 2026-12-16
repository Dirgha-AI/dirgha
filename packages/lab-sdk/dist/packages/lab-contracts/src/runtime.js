/** Vendor-neutral workcell runtime contracts. */
export const WORKCELL_SCHEMA = "dirgha.lab.workcell/1";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
export function validateWorkcell(raw) {
    const errors = [];
    if (!isRecord(raw))
        return ["workcell must be an object"];
    if (raw.schema !== WORKCELL_SCHEMA)
        errors.push(`schema must be ${WORKCELL_SCHEMA}`);
    if (!isNonEmptyString(raw.workcell_id))
        errors.push("workcell_id must be a non-empty string");
    if (!Array.isArray(raw.instruments) || raw.instruments.length === 0)
        errors.push("instruments must be a non-empty array");
    if (!["real", "simulated"].includes(String(raw.provenance)))
        errors.push("provenance must be real or simulated");
    if (raw.metadata !== undefined && !isRecord(raw.metadata))
        errors.push("metadata must be an object");
    return errors;
}
