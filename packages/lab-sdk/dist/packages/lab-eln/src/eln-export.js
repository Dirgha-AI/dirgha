/**
 * RO-Crate and .eln export plus an offline structural validator.
 *
 * The archive is a deterministic ZIP containing `mimetype`,
 * `ro-crate-metadata.json`, and immutable JSON/JSONL snapshots of records,
 * samples and the audit export. Validation is structural only: it is not a
 * full JSON-LD/RDF validator and makes no compliance claim.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { exportElnAudit, verifyElnAuditExport } from "./audit.js";
import { deepFreeze, isIsoTimestamp, isNonEmptyString, isRecord, isSha256Hex, sha256Hex, snapshot, } from "./canonical.js";
import { ElnError } from "./errors.js";
import { verifyElnRecordSnapshot, verifyElnSample, } from "./records.js";
import { createZip, readZipEntries } from "./zip.js";
export const ELN_MIMETYPE = "application/vnd.eln+zip";
export const ELN_ARCHIVE_MEDIA_TYPE = "application/vnd.eln+zip";
export const RO_CRATE_CONTEXT = "https://w3id.org/ro/crate/1.1/context";
export const RO_CRATE_PROFILE = "https://w3id.org/ro/crate/1.1";
export const RO_CRATE_METADATA = "ro-crate-metadata.json";
export const RO_CRATE_METADATA_FILE = "ro-crate-metadata.json";
function typeIncludes(node, expected) {
    const type = node["@type"];
    if (typeof type === "string")
        return type === expected;
    return Array.isArray(type) && type.includes(expected);
}
function entityId(value) {
    if (typeof value === "string")
        return value;
    if (isRecord(value) && typeof value["@id"] === "string")
        return value["@id"];
    return null;
}
function actorEntityId(actorId) {
    return `urn:dirgha:eln:actor:${encodeURIComponent(actorId)}`;
}
function recordEntityId(recordId) {
    return `urn:dirgha:eln:record:${encodeURIComponent(recordId)}`;
}
function sampleEntityId(sampleId) {
    return `urn:dirgha:eln:sample:${encodeURIComponent(sampleId)}`;
}
function jsonBytes(value) {
    return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}
function textBytes(value) {
    return new TextEncoder().encode(value);
}
/** Build a deterministic .eln archive (RO-Crate + records/samples/audit). */
export function buildElnArchive(store, options) {
    if (!isRecord(store) || typeof store.listRecords !== "function" || typeof store.listSamples !== "function" || typeof store.auditTrail !== "function") {
        throw new ElnError("INVALID_INPUT", "store must be an ElnStore");
    }
    if (!isRecord(options))
        throw new ElnError("INVALID_INPUT", "archive options must be an object");
    if (!isNonEmptyString(options.name))
        throw new ElnError("INVALID_INPUT", "archive name must be a non-empty string");
    if (options.description !== undefined && !isNonEmptyString(options.description)) {
        throw new ElnError("INVALID_INPUT", "archive description must be a non-empty string");
    }
    if (options.license !== undefined && !isNonEmptyString(options.license)) {
        throw new ElnError("INVALID_INPUT", "archive license must be a non-empty string");
    }
    if (options.exported_at !== undefined && !isIsoTimestamp(options.exported_at)) {
        throw new ElnError("INVALID_TIMESTAMP", "exported_at must be an ISO-8601 UTC timestamp");
    }
    const records = store.listRecords();
    const samples = store.listSamples();
    const auditEvents = store.auditTrail();
    const exportedAt = options.exported_at ?? auditEvents.at(-1)?.ts ?? "1970-01-01T00:00:00.000Z";
    const audit = exportElnAudit(auditEvents, {
        exported_at: exportedAt,
        allowUnsigned: options.allowUnsigned,
        signingKey: options.signingKey,
    });
    const fileEntries = [
        { name: "data/records.json", data: jsonBytes(records), encodingFormat: "application/json" },
        { name: "data/samples.json", data: jsonBytes(samples), encodingFormat: "application/json" },
        { name: "data/audit.jsonl", data: textBytes(audit.jsonl), encodingFormat: "application/x-ndjson" },
        { name: "data/audit-manifest.json", data: jsonBytes(audit.manifest), encodingFormat: "application/json" },
    ];
    const actors = new Set();
    for (const record of records) {
        actors.add(record.author_id);
        for (const version of record.versions)
            actors.add(version.actor_id);
        for (const signature of record.signatures)
            actors.add(signature.actor_id);
    }
    for (const sample of samples) {
        for (const event of sample.custody)
            actors.add(event.actor_id);
    }
    const graph = [
        {
            "@id": RO_CRATE_METADATA_FILE,
            "@type": "CreativeWork",
            about: { "@id": "./" },
            conformsTo: { "@id": RO_CRATE_PROFILE },
        },
        {
            "@id": "./",
            "@type": "Dataset",
            name: options.name,
            description: options.description ?? "Dirgha Lab ELN/LIMS export",
            datePublished: exportedAt,
            license: options.license ?? "NOASSERTION",
            hasPart: fileEntries.map((entry) => ({ "@id": entry.name })),
            mentions: [
                ...records.map((record) => ({ "@id": recordEntityId(record.record_id) })),
                ...samples.map((sample) => ({ "@id": sampleEntityId(sample.sample_id) })),
            ],
        },
        ...fileEntries.map((entry) => ({
            "@id": entry.name,
            "@type": "File",
            name: entry.name,
            encodingFormat: entry.encodingFormat,
            contentSize: entry.data.byteLength,
            sha256: sha256Hex(entry.data),
        })),
        ...[...actors].sort().map((actor) => ({
            "@id": actorEntityId(actor),
            "@type": "Person",
            name: actor,
        })),
        ...records.map((record) => ({
            "@id": recordEntityId(record.record_id),
            "@type": "CreativeWork",
            identifier: record.record_id,
            name: record.title,
            version: String(record.head_version),
            dateCreated: record.created_at,
            sha256: record.versions.at(-1)?.version_sha256 ?? "",
            author: { "@id": actorEntityId(record.author_id) },
            isPartOf: { "@id": "./" },
        })),
        ...samples.map((sample) => ({
            "@id": sampleEntityId(sample.sample_id),
            "@type": "CreativeWork",
            identifier: sample.sample_id,
            name: sample.name,
            dateCreated: sample.created_at,
            isPartOf: { "@id": "./" },
        })),
    ];
    const metadata = deepFreeze(snapshot({
        "@context": RO_CRATE_CONTEXT,
        "@graph": graph,
    }, "ro-crate-metadata"));
    const zipEntries = [
        { name: "mimetype", data: textBytes(ELN_MIMETYPE) },
        { name: RO_CRATE_METADATA_FILE, data: jsonBytes(metadata) },
        ...fileEntries.map((entry) => ({ name: entry.name, data: entry.data })),
    ];
    return createZip(zipEntries);
}
/** Offline structural validation of a .eln archive. Never throws. */
export function validateElnArchive(input, options = {}) {
    try {
        if (!(input instanceof Uint8Array))
            return { valid: false, errors: ["archive must be bytes"] };
        const zip = readZipEntries(input);
        const errors = [...zip.errors];
        if (zip.errors.length > 0)
            return { valid: false, errors };
        const entryMap = new Map();
        for (const entry of zip.entries)
            entryMap.set(entry.name, entry);
        const entryNames = zip.entries.map((entry) => entry.name);
        if (zip.entries[0]?.name !== "mimetype")
            errors.push("mimetype must be the first archive entry");
        const mimetype = entryMap.get("mimetype");
        if (mimetype === undefined) {
            errors.push("mimetype entry is missing");
        }
        else if (Buffer.from(mimetype.data).toString("utf8") !== ELN_MIMETYPE) {
            errors.push(`mimetype must be ${ELN_MIMETYPE}`);
        }
        const metadataEntry = entryMap.get(RO_CRATE_METADATA_FILE);
        if (metadataEntry === undefined) {
            errors.push(`${RO_CRATE_METADATA_FILE} is missing`);
            return { valid: false, errors, entries: entryNames };
        }
        let metadata;
        try {
            metadata = JSON.parse(Buffer.from(metadataEntry.data).toString("utf8"));
        }
        catch {
            return { valid: false, errors: [...errors, `${RO_CRATE_METADATA_FILE} is not valid JSON`], entries: entryNames };
        }
        if (!isRecord(metadata)) {
            return { valid: false, errors: [...errors, `${RO_CRATE_METADATA_FILE} must contain a JSON object`], entries: entryNames };
        }
        const context = metadata["@context"];
        const contextValid = typeof context === "string"
            ? context.includes("w3id.org/ro/crate/")
            : Array.isArray(context) && context.some((value) => typeof value === "string" && value.includes("w3id.org/ro/crate/"));
        if (!contextValid)
            errors.push("RO-Crate @context must reference w3id.org/ro/crate");
        if (!Array.isArray(metadata["@graph"])) {
            return { valid: false, errors: [...errors, "RO-Crate @graph must be an array"], entries: entryNames };
        }
        const graph = metadata["@graph"];
        const nodes = new Map();
        for (const node of graph) {
            if (!isRecord(node) || !isNonEmptyString(node["@id"])) {
                errors.push("every RO-Crate @graph node must be an object with a non-empty @id");
                continue;
            }
            if (nodes.has(node["@id"]))
                errors.push(`duplicate RO-Crate entity @id ${node["@id"]}`);
            nodes.set(node["@id"], node);
        }
        const descriptor = nodes.get(RO_CRATE_METADATA_FILE);
        if (descriptor === undefined) {
            errors.push(`RO-Crate metadata descriptor ${RO_CRATE_METADATA_FILE} is missing`);
        }
        else {
            if (!typeIncludes(descriptor, "CreativeWork"))
                errors.push("RO-Crate metadata descriptor must be a CreativeWork");
            if (entityId(descriptor.about) !== "./")
                errors.push("RO-Crate metadata descriptor about must be ./");
            const conforms = entityId(descriptor.conformsTo);
            if (conforms === null || !conforms.includes("w3id.org/ro/crate/")) {
                errors.push("RO-Crate metadata descriptor conformsTo must reference the RO-Crate profile");
            }
        }
        const root = nodes.get("./");
        if (root === undefined) {
            errors.push("RO-Crate root dataset ./ is missing");
        }
        else {
            if (!typeIncludes(root, "Dataset"))
                errors.push("RO-Crate root ./ must be a Dataset");
            if (!isNonEmptyString(root.name))
                errors.push("RO-Crate root dataset must have a name");
            if (!isIsoTimestamp(root.datePublished))
                errors.push("RO-Crate root dataset datePublished must be an ISO-8601 UTC timestamp");
            if (!Array.isArray(root.hasPart))
                errors.push("RO-Crate root dataset hasPart must be an array");
        }
        const referencedFiles = new Set();
        for (const [id, node] of nodes) {
            if (!typeIncludes(node, "File"))
                continue;
            if (id.startsWith("http://") || id.startsWith("https://") || id.startsWith("urn:") || id.startsWith("#")) {
                errors.push(`RO-Crate File entity ${id} must be a local relative path`);
                continue;
            }
            const path = id.startsWith("./") ? id.slice(2) : id;
            const entry = entryMap.get(path);
            if (entry === undefined) {
                errors.push(`RO-Crate File entity ${id} has no matching archive entry`);
                continue;
            }
            referencedFiles.add(path);
            if (node.contentSize !== undefined && node.contentSize !== entry.data.byteLength) {
                errors.push(`RO-Crate File ${id} contentSize does not match the archive entry`);
            }
            if (node.sha256 !== undefined) {
                if (!isSha256Hex(node.sha256))
                    errors.push(`RO-Crate File ${id} sha256 must be lowercase sha256 hex`);
                else if (node.sha256 !== sha256Hex(entry.data))
                    errors.push(`RO-Crate File ${id} sha256 does not match the archive entry`);
            }
        }
        for (const name of entryNames) {
            if (name === "mimetype" || name === RO_CRATE_METADATA_FILE)
                continue;
            if (!referencedFiles.has(name))
                errors.push(`archive entry ${name} is not referenced by an RO-Crate File entity`);
        }
        if (root !== undefined && Array.isArray(root.hasPart)) {
            for (const part of root.hasPart) {
                const partId = entityId(part);
                if (partId === null || !nodes.has(partId))
                    errors.push(`RO-Crate root hasPart references an unknown entity: ${String(partId)}`);
            }
        }
        const recordsEntry = entryMap.get("data/records.json");
        const samplesEntry = entryMap.get("data/samples.json");
        const auditEntry = entryMap.get("data/audit.jsonl");
        const auditManifestEntry = entryMap.get("data/audit-manifest.json");
        const signatureIds = new Set();
        const ceremonyIds = new Set();
        if (recordsEntry !== undefined) {
            try {
                const records = JSON.parse(Buffer.from(recordsEntry.data).toString("utf8"));
                if (!Array.isArray(records)) {
                    errors.push("data/records.json must be an array");
                }
                else {
                    records.forEach((record, index) => {
                        const result = verifyElnRecordSnapshot(record);
                        if (!result.valid)
                            errors.push(...result.errors.map((error) => `data/records.json[${index}]: ${error}`));
                        if (isRecord(record) && Array.isArray(record.signatures)) {
                            for (const signature of record.signatures) {
                                if (!isRecord(signature))
                                    continue;
                                if (isNonEmptyString(signature.signature_id)) {
                                    if (signatureIds.has(signature.signature_id))
                                        errors.push(`replayed signature_id ${signature.signature_id} across records`);
                                    signatureIds.add(signature.signature_id);
                                }
                                if (isNonEmptyString(signature.ceremony_id)) {
                                    if (ceremonyIds.has(signature.ceremony_id))
                                        errors.push(`replayed ceremony_id ${signature.ceremony_id} across records`);
                                    ceremonyIds.add(signature.ceremony_id);
                                }
                            }
                        }
                    });
                }
            }
            catch {
                errors.push("data/records.json is not valid JSON");
            }
        }
        if (samplesEntry !== undefined) {
            try {
                const samples = JSON.parse(Buffer.from(samplesEntry.data).toString("utf8"));
                if (!Array.isArray(samples)) {
                    errors.push("data/samples.json must be an array");
                }
                else {
                    samples.forEach((sample, index) => {
                        const result = verifyElnSample(sample);
                        if (!result.valid)
                            errors.push(...result.errors.map((error) => `data/samples.json[${index}]: ${error}`));
                    });
                }
            }
            catch {
                errors.push("data/samples.json is not valid JSON");
            }
        }
        if (auditEntry !== undefined && auditManifestEntry === undefined) {
            errors.push("data/audit-manifest.json is missing for data/audit.jsonl");
        }
        if (auditEntry === undefined && auditManifestEntry !== undefined) {
            errors.push("data/audit.jsonl is missing for data/audit-manifest.json");
        }
        if (auditEntry !== undefined && auditManifestEntry !== undefined) {
            try {
                const jsonl = Buffer.from(auditEntry.data).toString("utf8");
                const manifest = JSON.parse(Buffer.from(auditManifestEntry.data).toString("utf8"));
                const result = verifyElnAuditExport(jsonl, manifest, { allowUnsigned: options.allowUnsigned });
                if (!result.valid)
                    errors.push(...result.errors.map((error) => `audit export: ${error}`));
            }
            catch {
                errors.push("data/audit-manifest.json is not valid JSON");
            }
        }
        return { valid: errors.length === 0, errors, entries: entryNames };
    }
    catch (error) {
        return { valid: false, errors: [`ARCHIVE_VALIDATION_FAILED: ${error instanceof Error ? error.message : String(error)}`] };
    }
}
