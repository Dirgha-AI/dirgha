/**
 * Offline Dirgha Lab protocol-pack manifests, review, and local submissions.
 *
 * A passing review establishes structural validity and optional workcell
 * compilability only. It is not scientific validation, a licence grant, a
 * safety approval, or permission to execute physical actions.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import { validateProtocol, } from "../../lab-contracts/src/index.js";
import { canonicalJson, parsePublicEd25519Key, signEd25519Message, verifyEd25519Message, } from "../../lab-evidence/src/index.js";
export const PROTOCOL_PACK_SCHEMA = "dirgha.lab.protocol-pack/1";
export const PROTOCOL_PACK_REVIEW_SCHEMA = "dirgha.lab.protocol-pack-review/1";
export const PROTOCOL_PACK_SUBMISSION_SCHEMA = "dirgha.lab.protocol-pack-submission/1";
/** Typed loader failure; diagnostics never include file contents. */
export class ProtocolPackLoadError extends Error {
    code;
    path;
    errors;
    constructor(code, path, errors = []) {
        super(`${code}: ${path}${errors.length > 0 ? ` (${errors.join("; ")})` : ""}`);
        this.name = "ProtocolPackLoadError";
        this.code = code;
        this.path = path;
        this.errors = [...errors];
    }
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isSha256(value) {
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
/** Canonical JSON with sorted object keys, preserving array order. */
function canonicalize(value, path = "manifest", ancestors = new Set()) {
    if (value === null || typeof value === "string" || typeof value === "boolean")
        return value;
    if (typeof value === "number") {
        if (!Number.isFinite(value))
            throw new Error(`${path} must contain only finite numbers`);
        return value;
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
        const result = {};
        for (const key of Object.keys(value).sort()) {
            result[key] = canonicalize(value[key], `${path}.${key}`, ancestors);
        }
        return result;
    }
    finally {
        ancestors.delete(value);
    }
}
function manifestHash(manifest) {
    return createHash("sha256").update(JSON.stringify(canonicalize(manifest)), "utf8").digest("hex");
}
function safeManifestHash(manifest) {
    try {
        return manifestHash(manifest);
    }
    catch {
        return null;
    }
}
/** Structural validation; protocol semantics are delegated to validateProtocol. */
export function validateProtocolPackManifest(raw) {
    if (!isRecord(raw))
        return ["manifest must be an object"];
    const errors = [];
    if (raw.schema !== PROTOCOL_PACK_SCHEMA)
        errors.push(`schema must be ${PROTOCOL_PACK_SCHEMA}`);
    for (const field of ["pack_id", "version", "name", "description", "license"]) {
        if (!isNonEmptyString(raw[field]))
            errors.push(`${field} must be a non-empty string`);
    }
    if (!Array.isArray(raw.authors) || raw.authors.length === 0 || !raw.authors.every(isNonEmptyString)) {
        errors.push("authors must be a non-empty array of non-empty strings");
    }
    if (!Array.isArray(raw.protocols) || raw.protocols.length === 0) {
        errors.push("protocols must be a non-empty array");
    }
    else {
        const identities = new Set();
        raw.protocols.forEach((protocol, index) => {
            validateProtocol(protocol).forEach((error) => errors.push(`protocols[${index}]: ${error}`));
            if (isRecord(protocol) && isNonEmptyString(protocol.protocol_id) && isNonEmptyString(protocol.version)) {
                const identity = JSON.stringify([protocol.protocol_id, protocol.version]);
                if (identities.has(identity))
                    errors.push(`protocols[${index}]: duplicate protocol_id + version ${protocol.protocol_id}@${protocol.version}`);
                else
                    identities.add(identity);
            }
        });
    }
    if (raw.metadata !== undefined && !isRecord(raw.metadata))
        errors.push("metadata must be an object");
    return errors;
}
/** Load and validate a UTF-8 JSON protocol pack from the local filesystem. */
export function loadProtocolPack(path) {
    let text;
    try {
        text = readFileSync(path, "utf8");
    }
    catch (error) {
        const code = isRecord(error) && error.code === "ENOENT" ? "FILE_NOT_FOUND" : "READ_FAILED";
        throw new ProtocolPackLoadError(code, path);
    }
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch (error) {
        throw new ProtocolPackLoadError("MALFORMED_JSON", path, [error instanceof Error ? error.message : String(error)]);
    }
    const errors = validateProtocolPackManifest(raw);
    if (errors.length > 0)
        throw new ProtocolPackLoadError("INVALID_MANIFEST", path, errors);
    return raw;
}
function finalizeReview(manifest, checks) {
    const summary = {
        total: checks.length,
        passed: checks.filter((check) => check.status === "passed").length,
        failed: checks.filter((check) => check.status === "failed").length,
        skipped: checks.filter((check) => check.status === "skipped").length,
    };
    const identity = isRecord(manifest) ? manifest : {};
    return {
        schema: PROTOCOL_PACK_REVIEW_SCHEMA,
        pack: {
            pack_id: isNonEmptyString(identity.pack_id) ? identity.pack_id : "",
            version: isNonEmptyString(identity.version) ? identity.version : "",
        },
        manifest_sha256: safeManifestHash(manifest) ?? createHash("sha256").update('{"error":"non-canonical-manifest"}', "utf8").digest("hex"),
        passed: summary.failed === 0,
        summary,
        checks,
    };
}
/**
 * Deterministically review a manifest and optionally compile every protocol
 * against every supplied workcell. This function performs no I/O or execution.
 */
export function reviewProtocolPack(manifest, options = {}) {
    const checks = [];
    const errors = validateProtocolPackManifest(manifest);
    const contentError = safeManifestHash(manifest) === null ? "manifest must contain only canonical JSON values" : null;
    checks.push({
        id: "manifest.structure",
        status: errors.length === 0 && contentError === null ? "passed" : "failed",
        details: [...errors, ...(contentError === null ? [] : [contentError])],
    });
    const protocols = isRecord(manifest) && Array.isArray(manifest.protocols) ? manifest.protocols : [];
    if (protocols.length === 0) {
        checks.push({ id: "manifest.protocols", status: "failed", details: ["protocols must be a non-empty array"] });
    }
    protocols.forEach((protocol, protocolIndex) => {
        const protocolErrors = validateProtocol(protocol);
        checks.push({
            id: `protocol.${protocolIndex}.contract`,
            status: protocolErrors.length === 0 ? "passed" : "failed",
            details: protocolErrors.map((error) => `protocols[${protocolIndex}]: ${error}`),
        });
    });
    if (options.workcells === undefined) {
        checks.push({ id: "workcells.compile", status: "skipped", details: ["no workcells supplied; compilation was not attempted"] });
    }
    else {
        const workcells = options.workcells;
        if (workcells.length === 0) {
            checks.push({ id: "workcells.compile", status: "skipped", details: ["workcells array is empty; compilation was not attempted"] });
        }
        else {
            protocols.forEach((protocol, protocolIndex) => {
                workcells.forEach((workcell, workcellIndex) => {
                    const result = compileProtocol(protocol, workcell);
                    checks.push({
                        id: `compile.${protocolIndex}.${workcellIndex}`,
                        status: result.ok ? "passed" : "failed",
                        details: result.ok
                            ? [`${result.protocol?.actions.length ?? 0} action(s) compiled`]
                            : [...result.errors],
                    });
                });
            });
        }
    }
    return finalizeReview(manifest, checks);
}
/** Create a deterministic local bundle. This never submits or contacts a service. */
export function createProtocolPackSubmission(manifest, options = {}) {
    const review = reviewProtocolPack(manifest, options);
    return {
        schema: PROTOCOL_PACK_SUBMISSION_SCHEMA,
        manifest,
        manifest_sha256: review.manifest_sha256,
        review,
        status: review.passed ? "ready-for-review" : "rejected",
    };
}
function validateSummary(raw, checks) {
    if (!isRecord(raw))
        return ["summary must be an object"];
    const errors = [];
    for (const field of ["total", "passed", "failed", "skipped"]) {
        if (typeof raw[field] !== "number" || !Number.isInteger(raw[field]) || raw[field] < 0) {
            errors.push(`summary.${field} must be a non-negative integer`);
        }
    }
    if (errors.length > 0)
        return errors;
    const count = (status) => checks.filter((check) => isRecord(check) && check.status === status).length;
    if (raw.total !== checks.length)
        errors.push("summary.total must match checks length");
    if (raw.passed !== count("passed"))
        errors.push("summary.passed must match check statuses");
    if (raw.failed !== count("failed"))
        errors.push("summary.failed must match check statuses");
    if (raw.skipped !== count("skipped"))
        errors.push("summary.skipped must match check statuses");
    return errors;
}
/** Validate report shape, stable check identity, and internal count consistency. */
export function validateProtocolPackReview(raw) {
    if (!isRecord(raw))
        return ["review must be an object"];
    const errors = [];
    if (raw.schema !== PROTOCOL_PACK_REVIEW_SCHEMA)
        errors.push(`schema must be ${PROTOCOL_PACK_REVIEW_SCHEMA}`);
    if (!isRecord(raw.pack))
        errors.push("pack must be an object");
    else {
        if (!isNonEmptyString(raw.pack.pack_id))
            errors.push("pack.pack_id must be a non-empty string");
        if (!isNonEmptyString(raw.pack.version))
            errors.push("pack.version must be a non-empty string");
    }
    if (!isSha256(raw.manifest_sha256))
        errors.push("manifest_sha256 must be lowercase sha256 hex");
    if (typeof raw.passed !== "boolean")
        errors.push("passed must be a boolean");
    if (!Array.isArray(raw.checks)) {
        errors.push("checks must be an array");
    }
    else {
        const ids = new Set();
        raw.checks.forEach((check, index) => {
            if (!isRecord(check)) {
                errors.push(`checks[${index}] must be an object`);
                return;
            }
            if (!isNonEmptyString(check.id))
                errors.push(`checks[${index}].id must be a non-empty string`);
            else if (ids.has(check.id))
                errors.push(`checks[${index}].id must be unique`);
            else
                ids.add(check.id);
            if (!["passed", "failed", "skipped"].includes(String(check.status)))
                errors.push(`checks[${index}].status is unknown`);
            if (!Array.isArray(check.details) || !check.details.every(isNonEmptyString))
                errors.push(`checks[${index}].details must be an array of non-empty strings`);
        });
        errors.push(...validateSummary(raw.summary, raw.checks));
        if (typeof raw.passed === "boolean" && raw.passed !== raw.checks.every((check) => isRecord(check) && check.status !== "failed")) {
            errors.push("passed must match check statuses");
        }
    }
    return errors;
}
/** Validate a local submission bundle and its manifest/hash/review consistency. */
export function validateProtocolPackSubmission(raw) {
    if (!isRecord(raw))
        return ["submission must be an object"];
    const errors = [];
    if (raw.schema !== PROTOCOL_PACK_SUBMISSION_SCHEMA)
        errors.push(`schema must be ${PROTOCOL_PACK_SUBMISSION_SCHEMA}`);
    if (!isRecord(raw.manifest))
        errors.push("manifest must be an object");
    if (!isSha256(raw.manifest_sha256))
        errors.push("manifest_sha256 must be lowercase sha256 hex");
    if (!["ready-for-review", "rejected"].includes(String(raw.status)))
        errors.push("status is unknown");
    errors.push(...validateProtocolPackReview(raw.review).map((error) => `review.${error}`));
    if (!isRecord(raw.review))
        return errors;
    const review = raw.review;
    if (raw.manifest_sha256 !== review.manifest_sha256)
        errors.push("manifest_sha256 must match review.manifest_sha256");
    if (isRecord(raw.manifest) && safeManifestHash(raw.manifest) !== review.manifest_sha256) {
        errors.push("manifest_sha256 must match canonical manifest JSON");
    }
    if (isRecord(raw.manifest) && isRecord(review.pack)) {
        if (raw.manifest.pack_id !== review.pack.pack_id)
            errors.push("manifest.pack_id must match review.pack.pack_id");
        if (raw.manifest.version !== review.pack.version)
            errors.push("manifest.version must match review.pack.version");
    }
    if (raw.status === "ready-for-review") {
        if (validateProtocolPackManifest(raw.manifest).length > 0)
            errors.push("ready-for-review submissions require a valid manifest");
        if (review.passed !== true)
            errors.push("ready-for-review submissions require a passing review");
    }
    else if (raw.status === "rejected" && review.passed !== false) {
        errors.push("rejected submissions require a failing review");
    }
    return errors;
}
export const SIGNED_PROTOCOL_PACK_SCHEMA = "dirgha.lab.protocol-pack-signed/1";
export const PROTOCOL_PACK_SIGNATURE_DOMAIN = "dirgha.lab.protocol-pack-signature/1";
export const PROTOCOL_PACK_SIGNATURE_SCHEME = "ed25519-v1";
export class ProtocolPackSigningError extends Error {
    code;
    errors;
    constructor(code, message, errors = []) {
        super(`${code}: ${message}${errors.length > 0 ? ` (${errors.join("; ")})` : ""}`);
        this.name = "ProtocolPackSigningError";
        this.code = code;
        this.errors = [...errors];
    }
}
function versionMetadataFor(manifest) {
    return {
        pack_id: manifest.pack_id,
        pack_version: manifest.version,
        manifest_schema: PROTOCOL_PACK_SCHEMA,
        protocol_count: manifest.protocols.length,
    };
}
function signatureInput(manifestSha256, versionMetadata, keyId) {
    return canonicalJson({
        domain: PROTOCOL_PACK_SIGNATURE_DOMAIN,
        format_version: 1,
        manifest_sha256: manifestSha256,
        version_metadata: versionMetadata,
        signature: { scheme: PROTOCOL_PACK_SIGNATURE_SCHEME, key_id: keyId },
    });
}
/**
 * Sign a protocol pack manifest with Ed25519. The signed envelope binds the
 * canonical manifest hash and version metadata deterministically.
 */
export function signProtocolPack(manifest, options) {
    const manifestErrors = validateProtocolPackManifest(manifest);
    if (manifestErrors.length > 0) {
        throw new ProtocolPackSigningError("INVALID_MANIFEST", "cannot sign an invalid protocol pack manifest", manifestErrors);
    }
    const keyId = options.key_id ?? null;
    if (keyId !== null && !isNonEmptyString(keyId)) {
        throw new ProtocolPackSigningError("INVALID_KEY_ID", "key_id must be a non-empty string when supplied");
    }
    let manifestSha;
    try {
        manifestSha = manifestHash(manifest);
    }
    catch (error) {
        throw new ProtocolPackSigningError("INVALID_MANIFEST", error instanceof Error ? error.message : String(error));
    }
    const versionMetadata = versionMetadataFor(manifest);
    const value = signEd25519Message(signatureInput(manifestSha, versionMetadata, keyId), options.key);
    if (value === null) {
        throw new ProtocolPackSigningError("INVALID_SIGNING_KEY", "signing requires a valid Ed25519 private CryptoKey or PEM");
    }
    return {
        schema: SIGNED_PROTOCOL_PACK_SCHEMA,
        format_version: 1,
        manifest,
        manifest_sha256: manifestSha,
        version_metadata: versionMetadata,
        signature: { scheme: PROTOCOL_PACK_SIGNATURE_SCHEME, key_id: keyId, value },
    };
}
/** Deterministic canonical JSON serialization of a signed pack envelope. */
export function serializeSignedProtocolPack(pack) {
    return canonicalJson(pack);
}
/** Structural validation of a signed pack envelope (no signature check). */
export function validateSignedProtocolPack(raw) {
    if (!isRecord(raw))
        return ["signed pack must be an object"];
    const errors = [];
    if (raw.schema !== SIGNED_PROTOCOL_PACK_SCHEMA)
        errors.push(`schema must be ${SIGNED_PROTOCOL_PACK_SCHEMA}`);
    if (raw.format_version !== 1)
        errors.push("format_version must be 1");
    if (!isRecord(raw.manifest))
        errors.push("manifest must be an object");
    if (!isSha256(raw.manifest_sha256))
        errors.push("manifest_sha256 must be lowercase sha256 hex");
    if (!isRecord(raw.version_metadata)) {
        errors.push("version_metadata must be an object");
    }
    else {
        const metadata = raw.version_metadata;
        if (!isNonEmptyString(metadata.pack_id))
            errors.push("version_metadata.pack_id must be a non-empty string");
        if (!isNonEmptyString(metadata.pack_version))
            errors.push("version_metadata.pack_version must be a non-empty string");
        if (metadata.manifest_schema !== PROTOCOL_PACK_SCHEMA)
            errors.push(`version_metadata.manifest_schema must be ${PROTOCOL_PACK_SCHEMA}`);
        if (typeof metadata.protocol_count !== "number" || !Number.isInteger(metadata.protocol_count) || metadata.protocol_count < 1) {
            errors.push("version_metadata.protocol_count must be a positive integer");
        }
    }
    if (!isRecord(raw.signature)) {
        errors.push("signature must be an object");
    }
    else {
        const signature = raw.signature;
        if (signature.scheme !== PROTOCOL_PACK_SIGNATURE_SCHEME)
            errors.push(`signature.scheme must be ${PROTOCOL_PACK_SIGNATURE_SCHEME}`);
        if (signature.key_id !== null && !isNonEmptyString(signature.key_id))
            errors.push("signature.key_id must be null or a non-empty string");
        if (typeof signature.value !== "string" || signature.value.length === 0)
            errors.push("signature.value must be a non-empty string");
    }
    return errors;
}
function failVerification(errors, manifestSha256 = null) {
    return { ok: false, errors: [...errors], manifest_sha256: manifestSha256 };
}
/**
 * Verify a signed protocol pack envelope fail-closed. Rejects tampered
 * manifests, mismatched version metadata, malformed signatures, and wrong keys.
 */
export function verifySignedProtocolPack(raw, options) {
    try {
        const shapeErrors = validateSignedProtocolPack(raw);
        if (shapeErrors.length > 0)
            return failVerification(shapeErrors.map((error) => `INVALID_SIGNED_PACK: ${error}`));
        const pack = raw;
        const manifestErrors = validateProtocolPackManifest(pack.manifest);
        if (manifestErrors.length > 0) {
            return failVerification(manifestErrors.map((error) => `INVALID_MANIFEST: ${error}`));
        }
        let expectedManifestSha;
        try {
            expectedManifestSha = manifestHash(pack.manifest);
        }
        catch (error) {
            return failVerification([`INVALID_MANIFEST: ${error instanceof Error ? error.message : String(error)}`]);
        }
        const errors = [];
        if (pack.manifest_sha256 !== expectedManifestSha) {
            errors.push("MANIFEST_HASH_MISMATCH: manifest_sha256 does not match canonical manifest JSON");
        }
        const expectedMetadata = versionMetadataFor(pack.manifest);
        const metadata = pack.version_metadata;
        if (metadata.pack_id !== expectedMetadata.pack_id ||
            metadata.pack_version !== expectedMetadata.pack_version ||
            metadata.manifest_schema !== expectedMetadata.manifest_schema ||
            metadata.protocol_count !== expectedMetadata.protocol_count) {
            errors.push("VERSION_METADATA_MISMATCH: version_metadata does not match the manifest");
        }
        if (parsePublicEd25519Key(options?.publicKey) === null) {
            errors.push("INVALID_PUBLIC_KEY: verification requires a valid Ed25519 public CryptoKey or PEM");
        }
        else {
            const input = signatureInput(expectedManifestSha, expectedMetadata, pack.signature.key_id);
            if (!verifyEd25519Message(input, pack.signature.value, options.publicKey)) {
                errors.push("INVALID_SIGNATURE: Ed25519 signature verification failed");
            }
        }
        return errors.length === 0
            ? { ok: true, errors: [], manifest_sha256: expectedManifestSha }
            : failVerification(errors, expectedManifestSha);
    }
    catch (error) {
        return failVerification([`VERIFICATION_FAILED: ${error instanceof Error ? error.message : String(error)}`]);
    }
}
