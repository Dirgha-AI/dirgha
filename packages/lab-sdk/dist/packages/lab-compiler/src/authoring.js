/**
 * Deterministic compiler for protocol authoring v2 documents.
 *
 * Lowers typed parameters with units, preconditions, stop conditions, and
 * steps into the frozen protocol contract, compiles against a workcell, and
 * emits a canonical compiled plan bound by `plan_sha256`.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { createHash } from "node:crypto";
import { COMPILED_PROTOCOL_V2_SCHEMA, LAB_PROTOCOL_SCHEMA, QUANTITY_BASE_UNITS, QUANTITY_TYPES, toBaseUnit, validateProtocolAuthoring, } from "../../lab-contracts/src/index.js";
import { compileProtocol } from "./index.js";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasOwn(record, key) {
    return Object.prototype.hasOwnProperty.call(record, key);
}
function canonicalize(value, path, ancestors) {
    if (value === null || typeof value === "string" || typeof value === "boolean")
        return value;
    if (typeof value === "number") {
        if (!Number.isFinite(value))
            throw new Error(`${path} must contain only finite numbers`);
        return Object.is(value, -0) ? 0 : value;
    }
    if (typeof value !== "object")
        throw new Error(`${path} contains a non-JSON value`);
    if (ancestors.has(value))
        throw new Error(`${path} must not contain cycles`);
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((entry, index) => canonicalize(entry, `${path}[${index}]`, ancestors));
        }
        const record = value;
        const result = {};
        for (const key of Object.keys(record).sort()) {
            result[key] = canonicalize(record[key], `${path}.${key}`, ancestors);
        }
        return result;
    }
    finally {
        ancestors.delete(value);
    }
}
function canonicalJson(value, path = "value") {
    return JSON.stringify(canonicalize(value, path, new Set()));
}
function sha256Hex(input) {
    return createHash("sha256").update(input, "utf8").digest("hex");
}
function failure(errors, warnings = []) {
    return { ok: false, plan: null, canonical_json: null, sha256: null, errors: [...errors], warnings: [...warnings] };
}
function dedupe(values) {
    const seen = new Set();
    const result = [];
    for (const value of values) {
        if (seen.has(value))
            continue;
        seen.add(value);
        result.push(value);
    }
    return result;
}
function resolveDeclaredValue(doc, name) {
    const declaration = doc.parameters[name];
    if (declaration === undefined)
        throw new Error(`parameter "${name}" is not declared`);
    if (QUANTITY_TYPES.includes(declaration.type)) {
        const converted = toBaseUnit(declaration.type, declaration.value, declaration.unit);
        if (converted === null)
            throw new Error(`parameter "${name}" has an invalid unit`);
        return converted;
    }
    return canonicalize(declaration.value, `parameters.${name}.value`, new Set());
}
function resolveStepValue(doc, value, path) {
    if (isRecord(value) && hasOwn(value, "$ref")) {
        const name = value.$ref;
        return resolveDeclaredValue(doc, name);
    }
    if (isRecord(value) && hasOwn(value, "$quantity")) {
        const quantity = value.$quantity;
        const converted = toBaseUnit(quantity.type, quantity.value, quantity.unit);
        if (converted === null)
            throw new Error(`${path} has an invalid quantity`);
        return converted;
    }
    return canonicalize(value, path, new Set());
}
function lowerAuthoring(doc) {
    const resolvedParameters = {};
    for (const name of Object.keys(doc.parameters).sort()) {
        resolvedParameters[name] = resolveDeclaredValue(doc, name);
    }
    const preconditions = dedupe(doc.preconditions);
    const steps = doc.steps.map((step) => {
        const parameters = {};
        for (const key of Object.keys(step.parameters).sort()) {
            parameters[key] = resolveStepValue(doc, step.parameters[key], `steps.${step.id}.parameters.${key}`);
        }
        const combinedPreconditions = dedupe([...preconditions, ...(step.preconditions ?? [])]);
        return {
            id: step.id,
            action: step.action,
            ...(step.instrument === undefined ? {} : { instrument: step.instrument }),
            parameters,
            ...(combinedPreconditions.length > 0 ? { preconditions: combinedPreconditions } : {}),
            ...(step.postconditions === undefined ? {} : { postconditions: [...step.postconditions] }),
            ...(step.max_duration_s === undefined ? {} : { max_duration_s: step.max_duration_s }),
            ...(step.hazard === undefined ? {} : { hazard: step.hazard }),
        };
    });
    const protocol = {
        schema: LAB_PROTOCOL_SCHEMA,
        protocol_id: doc.protocol_id,
        version: doc.version,
        name: doc.name,
        steps,
        parameters: resolvedParameters,
        hazards: [...doc.hazards],
        stop_conditions: [...doc.stop_conditions],
        ...(doc.metadata === undefined ? {} : { metadata: doc.metadata }),
    };
    return { protocol, preconditions };
}
/**
 * Compile an authoring v2 document against a workcell. Never throws for
 * malformed input: invalid or ambiguous inputs fail closed with named errors.
 */
export function compileProtocolAuthoring(input, workcell) {
    try {
        const validationErrors = validateProtocolAuthoring(input);
        if (validationErrors.length > 0)
            return failure(validationErrors);
        const doc = input;
        let authoringCanonical;
        try {
            authoringCanonical = canonicalJson(doc, "authoring");
        }
        catch (error) {
            return failure([`INVALID_AUTHORING_CONTENT: ${error instanceof Error ? error.message : String(error)}`]);
        }
        const { protocol: labProtocol, preconditions } = lowerAuthoring(doc);
        let protocolCanonical;
        try {
            protocolCanonical = canonicalJson(labProtocol, "protocol");
        }
        catch (error) {
            return failure([`INVALID_PROTOCOL_CONTENT: ${error instanceof Error ? error.message : String(error)}`]);
        }
        const compiled = compileProtocol(labProtocol, workcell);
        if (!compiled.ok || compiled.protocol === null) {
            return failure(compiled.errors, compiled.warnings);
        }
        const unsignedPlan = {
            schema: COMPILED_PROTOCOL_V2_SCHEMA,
            source: {
                protocol_id: doc.protocol_id,
                version: doc.version,
                authoring_sha256: sha256Hex(authoringCanonical),
                protocol_sha256: sha256Hex(protocolCanonical),
            },
            units: { ...QUANTITY_BASE_UNITS },
            preconditions: [...preconditions],
            stop_conditions: [...doc.stop_conditions],
            actions: compiled.protocol.actions,
            required_instruments: compiled.protocol.required_instruments,
            estimated_duration_s: compiled.protocol.estimated_duration_s,
            warnings: compiled.protocol.warnings,
        };
        const unsignedCanonical = canonicalJson(unsignedPlan, "plan");
        const planSha = sha256Hex(unsignedCanonical);
        const plan = { ...unsignedPlan, plan_sha256: planSha };
        const canonical_json = canonicalJson(plan, "plan");
        return {
            ok: true,
            plan,
            canonical_json,
            sha256: planSha,
            errors: [],
            warnings: [...compiled.warnings],
        };
    }
    catch (error) {
        return failure([`COMPILATION_FAILED: ${error instanceof Error ? error.message : String(error)}`]);
    }
}
/** Verify a compiled v2 plan's digest and required fields without trusting it. */
export function verifyCompiledProtocolV2(raw) {
    try {
        if (!isRecord(raw))
            return { ok: false, errors: ["INVALID_PLAN: compiled plan must be an object"] };
        if (raw.schema !== COMPILED_PROTOCOL_V2_SCHEMA) {
            return { ok: false, errors: [`INVALID_PLAN: schema must be ${COMPILED_PROTOCOL_V2_SCHEMA}`] };
        }
        if (typeof raw.plan_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.plan_sha256)) {
            return { ok: false, errors: ["INVALID_PLAN: plan_sha256 must be lowercase sha256 hex"] };
        }
        const { plan_sha256: _planSha, ...unsigned } = raw;
        const expected = sha256Hex(canonicalJson(unsigned, "plan"));
        if (expected !== raw.plan_sha256) {
            return { ok: false, errors: ["PLAN_HASH_MISMATCH: plan_sha256 does not match canonical plan JSON"] };
        }
        return { ok: true, errors: [] };
    }
    catch (error) {
        return { ok: false, errors: [`INVALID_PLAN: ${error instanceof Error ? error.message : String(error)}`] };
    }
}
