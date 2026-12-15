/** Production assay result and QC contracts. */
export const ASSAY_RESULT_SCHEMA = "dirgha.lab.assay-result/1";
export const ASSAY_QC_STATUSES = ["pass", "fail", "warn", "unknown"];
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}
export function validateAssayResult(raw) {
    const errors = [];
    if (!isRecord(raw))
        return ["assay result must be an object"];
    if (raw.schema !== ASSAY_RESULT_SCHEMA)
        errors.push(`schema must be ${ASSAY_RESULT_SCHEMA}`);
    for (const field of ["assay_id", "campaign_id", "kind"]) {
        if (!isNonEmptyString(raw[field]))
            errors.push(`${field} must be a non-empty string`);
    }
    if (typeof raw.protocol_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.protocol_sha256))
        errors.push("protocol_sha256 must be lowercase sha256 hex");
    if (!Array.isArray(raw.samples) || raw.samples.length === 0)
        errors.push("samples must be a non-empty array");
    else
        raw.samples.forEach((sample, index) => {
            const path = `samples[${index}]`;
            if (!isRecord(sample)) {
                errors.push(`${path} must be an object`);
                return;
            }
            if (!isNonEmptyString(sample.sample_id))
                errors.push(`${path}.sample_id must be a non-empty string`);
            if (!isFiniteNumber(sample.value))
                errors.push(`${path}.value must be finite`);
            if (!isNonEmptyString(sample.unit))
                errors.push(`${path}.unit must be a non-empty string`);
            if (!Array.isArray(sample.replicates) || sample.replicates.length === 0 || sample.replicates.some((value) => !isFiniteNumber(value)))
                errors.push(`${path}.replicates must be a non-empty numeric array`);
            if (!isRecord(sample.raw_artifact) || typeof sample.raw_artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sample.raw_artifact.sha256))
                errors.push(`${path}.raw_artifact.sha256 must be lowercase sha256 hex`);
            if (!ASSAY_QC_STATUSES.includes(sample.qc))
                errors.push(`${path}.qc is unknown`);
        });
    if (!Array.isArray(raw.controls))
        errors.push("controls must be an array");
    else
        raw.controls.forEach((control, index) => {
            const path = `controls[${index}]`;
            if (!isRecord(control)) {
                errors.push(`${path} must be an object`);
                return;
            }
            if (!isNonEmptyString(control.control_id))
                errors.push(`${path}.control_id must be a non-empty string`);
            if (!isNonEmptyString(control.expected))
                errors.push(`${path}.expected must be a non-empty string`);
            if (!isNonEmptyString(control.observed))
                errors.push(`${path}.observed must be a non-empty string`);
            if (typeof control.passed !== "boolean")
                errors.push(`${path}.passed must be boolean`);
        });
    if (!isRecord(raw.qc) || typeof raw.qc.passed !== "boolean" || !Array.isArray(raw.qc.checks))
        errors.push("qc must contain passed and checks");
    else
        raw.qc.checks.forEach((check, index) => {
            if (!isRecord(check) || !isNonEmptyString(check.name) || typeof check.passed !== "boolean" || !isNonEmptyString(check.details))
                errors.push(`qc.checks[${index}] is malformed`);
        });
    if (!["real", "simulated"].includes(String(raw.provenance)))
        errors.push("provenance must be real or simulated");
    if (raw.metadata !== undefined && !isRecord(raw.metadata))
        errors.push("metadata must be an object");
    return errors;
}
