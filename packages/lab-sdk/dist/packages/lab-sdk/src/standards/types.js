/**
 * Standards-shaped import adapters (LB8).
 *
 * These adapters read *fixtures shaped like* common lab-automation data
 * standards (SiLA 2, OPC UA and LADS) and map them into the canonical Dirgha
 * Lab protocol model. They are clean-room, fixture-only mappings: nothing here
 * speaks gRPC/HTTP2, opens a socket, browses an address space or talks to an
 * instrument. No conformance to any standard is claimed or tested; the result
 * always records `conformance: "not-claimed"`.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { validateProtocol, } from "../../../lab-contracts/src/index.js";
export const STANDARDS_IMPORT_SCHEMA = "dirgha.lab.standards-import/1";
export const STANDARDS_FORMATS = ["sila2-shaped", "opc-ua-shaped", "lads-shaped"];
export function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
/** Deterministic identifier slug: lowercase words joined by underscores. */
export function slug(value) {
    const slugged = value
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
    return slugged.length > 0 ? slugged : "step";
}
export function sourceFor(format, formatVersion, extraNotes = []) {
    return {
        format,
        format_version: formatVersion,
        conformance: "not-claimed",
        notes: [
            "Fixture-only structural mapping into the canonical Dirgha Lab protocol model.",
            "No conformance to the source standard is claimed or tested; no network or instrument access occurs.",
            ...extraNotes,
        ],
    };
}
/**
 * Validate a mapped protocol and wrap it in a deterministic import result.
 * Invalid drafts fail closed with `protocol: null`.
 */
export function finishImport(format, source, draft) {
    const protocol = {
        schema: "dirgha.lab.protocol/1",
        protocol_id: draft.protocol_id,
        version: draft.version ?? "1.0.0",
        name: draft.name,
        steps: draft.steps,
        parameters: draft.parameters ?? {},
        hazards: draft.hazards ?? [],
        stop_conditions: draft.stop_conditions ?? ["operator_stop"],
        metadata: {
            import: {
                schema: STANDARDS_IMPORT_SCHEMA,
                format: source.format,
                format_version: source.format_version,
                conformance: source.conformance,
            },
        },
    };
    const errors = validateProtocol(protocol);
    if (errors.length > 0) {
        return { ok: false, format, protocol: null, source, errors, warnings: [] };
    }
    return { ok: true, format, protocol, source, errors: [], warnings: [] };
}
export function failedImport(format, source, errors) {
    return { ok: false, format, protocol: null, source, errors, warnings: [] };
}
export function uniqueStepId(base, used) {
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
        candidate = `${base}_${suffix}`;
        suffix += 1;
    }
    used.add(candidate);
    return candidate;
}
