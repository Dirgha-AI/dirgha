/**
 * Tamper-evident, optionally Ed25519-signed audit log export for lab operations.
 *
 * `exportAuditLog` writes each entry as canonical JSON on its own JSONL line
 * and returns a manifest whose SHA-256 chain binds every entry to its sequence
 * number and to the previous link. New exports require an Ed25519 signing key;
 * `allowUnsigned: true` is an explicit development-only opt-in.
 *
 * `verifyAuditExport` recomputes the chain from the JSONL and fails closed on
 * an altered entry, a reordered entry, an altered manifest field, or a
 * truncated log. Signed exports additionally require a trusted Ed25519 public
 * key (or trust store) and reject unsigned exports unless explicitly allowed.
 *
 * An optional `anchorHook` receives the core manifest digest so callers can
 * attach an external timestamp/transparency anchor record. The anchor is bound
 * to the manifest digest and covered by the signature; no network call is made
 * by this package.
 */
import { createHash } from "node:crypto";
import { isCanonicalEd25519Signature, privateEd25519Key, signEd25519Base64, verifyEd25519Base64, } from "../../lab-evidence/src/crypto.js";
import { resolveTrustedEd25519Keys, } from "../../lab-evidence/src/trust-store.js";
import { LabOpsError } from "./errors.js";
import { requireNonEmptyString, timestampMs } from "./internal.js";
export const AUDIT_EXPORT_SCHEMA = "dirgha.lab.audit-export/1";
/** Previous-hash value for the first link: 64 zero hex characters. */
export const AUDIT_GENESIS_SHA256 = "0".repeat(64);
export const AUDIT_EXPORT_SIGNATURE_DOMAIN = "dirgha.lab.audit-export-signature/1";
export const AUDIT_EXPORT_SCHEMES = ["unsigned-dev", "ed25519-v1"];
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isTimestamp(value) {
    return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}
function validateAnchor(anchor, expectedManifestSha256, path = "anchor") {
    if (!isRecord(anchor))
        return [`${path} must be an object`];
    const errors = [];
    if (!isNonEmptyString(anchor.type))
        errors.push(`${path}.type must be a non-empty string`);
    if (!isNonEmptyString(anchor.ref))
        errors.push(`${path}.ref must be a non-empty string`);
    if (typeof anchor.anchored_sha256 !== "string" || !SHA256_PATTERN.test(anchor.anchored_sha256)) {
        errors.push(`${path}.anchored_sha256 must be lowercase sha256 hex`);
    }
    else if (anchor.anchored_sha256 !== expectedManifestSha256) {
        errors.push(`${path}.anchored_sha256 does not match the manifest content`);
    }
    if (anchor.anchored_at !== undefined && !isTimestamp(anchor.anchored_at)) {
        errors.push(`${path}.anchored_at must be an ISO timestamp`);
    }
    return errors;
}
function manifestCore(manifest) {
    return {
        schema: manifest.schema,
        entries: manifest.entries,
        head_sha256: manifest.head_sha256,
        chain: manifest.chain,
        ...(manifest.exported_at === undefined ? {} : { exported_at: manifest.exported_at }),
        ...(manifest.tenant_id === undefined ? {} : { tenant_id: manifest.tenant_id }),
    };
}
function manifestSignatureInput(manifest) {
    const unsigned = { ...manifest };
    delete unsigned.signature;
    return canonicalJson({ domain: AUDIT_EXPORT_SIGNATURE_DOMAIN, manifest: unsigned });
}
/** Export entries as canonical JSONL plus a chained manifest. */
export function exportAuditLog(entries, options = {}) {
    if (!Array.isArray(entries)) {
        throw new LabOpsError("AUDIT_EXPORT_INVALID", "entries must be an array");
    }
    if (typeof options !== "object" || options === null) {
        throw new LabOpsError("AUDIT_EXPORT_INVALID", "options must be an object");
    }
    if (options.exported_at !== undefined)
        timestampMs(options.exported_at, "exported_at");
    if (options.tenant_id !== undefined)
        requireNonEmptyString(options.tenant_id, "tenant_id");
    if (options.keyId !== undefined)
        requireNonEmptyString(options.keyId, "keyId");
    if (options.signingKey === undefined && options.allowUnsigned !== true) {
        throw new LabOpsError("AUDIT_SIGNING_KEY_REQUIRED", "audit export requires an Ed25519 signingKey; pass allowUnsigned: true for explicit development-only unsigned export");
    }
    if (options.signingKey !== undefined && privateEd25519Key(options.signingKey) === null) {
        throw new LabOpsError("INVALID_INPUT", "signingKey must be a valid Ed25519 private CryptoKey or PKCS#8 PEM", { field: "signingKey" });
    }
    if (options.keyId !== undefined && options.signingKey === undefined) {
        throw new LabOpsError("INVALID_INPUT", "keyId requires signingKey", { field: "keyId" });
    }
    if (options.anchor !== undefined && options.anchorHook !== undefined) {
        throw new LabOpsError("INVALID_INPUT", "pass either anchor or anchorHook, not both");
    }
    if (options.anchorHook !== undefined && typeof options.anchorHook !== "function") {
        throw new LabOpsError("INVALID_INPUT", "anchorHook must be a function", { field: "anchorHook" });
    }
    const lines = [];
    const chain = [];
    let previous = AUDIT_GENESIS_SHA256;
    entries.forEach((entry, index) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            throw new LabOpsError("AUDIT_EXPORT_INVALID", `entries[${index}] must be an object`, { index });
        }
        lines.push(canonicalJson(entry, `entries[${index}]`));
        const hash = entryHash(index, entry);
        chain.push({ seq: index, sha256: hash, prev_sha256: previous });
        previous = hash;
    });
    const core = {
        schema: AUDIT_EXPORT_SCHEMA,
        entries: lines.length,
        head_sha256: previous,
        chain,
        ...(options.exported_at === undefined ? {} : { exported_at: options.exported_at }),
        ...(options.tenant_id === undefined ? {} : { tenant_id: options.tenant_id }),
    };
    const coreSha256 = sha256Hex(canonicalJson(manifestCore(core)));
    let anchor;
    if (options.anchor !== undefined) {
        const anchorErrors = validateAnchor(options.anchor, coreSha256);
        if (anchorErrors.length > 0)
            throw new LabOpsError("AUDIT_EXPORT_INVALID", anchorErrors.join("; "));
        anchor = options.anchor;
    }
    else if (options.anchorHook !== undefined) {
        let produced;
        try {
            produced = options.anchorHook({
                schema: AUDIT_EXPORT_SCHEMA,
                entries: lines.length,
                head_sha256: previous,
                manifest_sha256: coreSha256,
            });
        }
        catch (error) {
            throw new LabOpsError("AUDIT_EXPORT_INVALID", `anchorHook failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const anchorErrors = validateAnchor(produced, coreSha256, "anchorHook result");
        if (anchorErrors.length > 0)
            throw new LabOpsError("AUDIT_EXPORT_INVALID", anchorErrors.join("; "));
        anchor = produced;
    }
    const scheme = options.signingKey === undefined ? "unsigned-dev" : "ed25519-v1";
    const unsignedManifest = {
        ...core,
        ...(anchor === undefined ? {} : { anchor }),
        scheme,
        ...(options.keyId === undefined ? {} : { key_id: options.keyId }),
        signature: null,
    };
    const signature = options.signingKey === undefined
        ? null
        : signEd25519Base64(manifestSignatureInput(unsignedManifest), options.signingKey);
    const manifest = { ...unsignedManifest, signature };
    return { jsonl: lines.length === 0 ? "" : `${lines.join("\n")}\n`, manifest };
}
/**
 * Recompute the export from its JSONL and compare it with the manifest.
 * Returns a verdict instead of throwing so a malformed pair is reported as
 * invalid rather than crashing an auditor's tooling.
 */
export function verifyAuditExport(jsonl, manifest, options = {}) {
    if (typeof jsonl !== "string")
        return { valid: false, errors: ["jsonl must be a string"] };
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
        return { valid: false, errors: ["manifest must be an object"] };
    }
    const errors = [];
    if (manifest.schema !== AUDIT_EXPORT_SCHEMA)
        errors.push(`manifest schema must be ${AUDIT_EXPORT_SCHEMA}`);
    if (!Number.isInteger(manifest.entries) || manifest.entries < 0)
        errors.push("manifest entries must be a non-negative integer");
    if (typeof manifest.head_sha256 !== "string" || !SHA256_PATTERN.test(manifest.head_sha256)) {
        errors.push("manifest head_sha256 must be lowercase sha256 hex");
    }
    if (!Array.isArray(manifest.chain))
        errors.push("manifest chain must be an array");
    if (manifest.key_id !== undefined && !isNonEmptyString(manifest.key_id))
        errors.push("manifest key_id must be a non-empty string");
    if (manifest.signature !== undefined && manifest.signature !== null && !isNonEmptyString(manifest.signature)) {
        errors.push("manifest signature must be a non-empty string or null");
    }
    // Exactly one trailing newline is allowed and ignored; interior blank lines
    // are not, because every line must carry one entry.
    const normalized = jsonl.endsWith("\n") ? jsonl.slice(0, -1) : jsonl;
    const lines = normalized.length === 0 ? [] : normalized.split("\n");
    if (jsonl !== "" && normalized.length === 0)
        errors.push("JSONL contains a blank line");
    const entries = [];
    lines.forEach((line, index) => {
        if (line.trim().length === 0) {
            errors.push(`JSONL line ${index + 1} is blank`);
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            errors.push(`JSONL line ${index + 1} is not valid JSON`);
            return;
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            errors.push(`JSONL line ${index + 1} must be a JSON object`);
            return;
        }
        if (canonicalJson(parsed) !== line)
            errors.push(`JSONL line ${index + 1} is not canonical JSON`);
        entries.push(parsed);
    });
    if (entries.length === lines.length) {
        if (Number.isInteger(manifest.entries) && manifest.entries !== entries.length) {
            errors.push(`manifest declares ${manifest.entries} entries but JSONL contains ${entries.length}`);
        }
        if (Array.isArray(manifest.chain) && manifest.chain.length !== entries.length) {
            errors.push(`manifest chain has ${manifest.chain.length} links but JSONL contains ${entries.length} entries`);
        }
    }
    let previous = AUDIT_GENESIS_SHA256;
    const recomputed = [];
    entries.forEach((entry, index) => {
        const hash = entryHash(index, entry);
        recomputed.push({ seq: index, sha256: hash, prev_sha256: previous });
        previous = hash;
    });
    if (Array.isArray(manifest.chain)) {
        manifest.chain.forEach((link, index) => {
            const expected = recomputed[index];
            if (expected === undefined) {
                errors.push(`manifest chain link ${index} has no matching entry`);
                return;
            }
            if (typeof link !== "object" || link === null) {
                errors.push(`manifest chain link ${index} must be an object`);
                return;
            }
            if (link.seq !== expected.seq)
                errors.push(`manifest chain link ${index} seq mismatch`);
            if (link.sha256 !== expected.sha256)
                errors.push(`manifest chain link ${index} sha256 mismatch`);
            if (link.prev_sha256 !== expected.prev_sha256)
                errors.push(`manifest chain link ${index} prev_sha256 mismatch`);
        });
    }
    if (manifest.head_sha256 !== previous)
        errors.push("manifest head_sha256 does not match the exported log");
    let coreSha256 = null;
    try {
        coreSha256 = sha256Hex(canonicalJson(manifestCore(manifest)));
    }
    catch {
        errors.push("manifest core cannot be canonicalized");
    }
    if (manifest.anchor !== undefined && coreSha256 !== null) {
        errors.push(...validateAnchor(manifest.anchor, coreSha256, "manifest anchor"));
    }
    const scheme = manifest.scheme ?? "unsigned-dev";
    if (!AUDIT_EXPORT_SCHEMES.includes(scheme)) {
        errors.push("manifest scheme must be unsigned-dev or ed25519-v1");
    }
    else if (scheme === "unsigned-dev") {
        if (options.allowUnsigned !== true)
            errors.push("unsigned-dev audit export requires explicit allowUnsigned acceptance");
        if (manifest.signature !== undefined && manifest.signature !== null)
            errors.push("unsigned-dev signature must be null");
    }
    else {
        const signature = manifest.signature;
        if (!isCanonicalEd25519Signature(signature)) {
            errors.push("Ed25519 signature must be canonical base64 for 64 bytes");
        }
        else {
            const input = manifestSignatureInput(manifest);
            if (options.trustStore !== undefined) {
                const keyId = options.keyId ?? manifest.key_id;
                const resolution = resolveTrustedEd25519Keys(options.trustStore, {
                    ...(keyId === undefined ? {} : { keyId }),
                    ...(options.now === undefined ? {} : { now: options.now }),
                });
                if (resolution.errors.length > 0) {
                    errors.push(...resolution.errors);
                }
                else {
                    const verified = resolution.keys.some((entry) => verifyEd25519Base64(input, signature, entry.key));
                    if (!verified)
                        errors.push("Ed25519 signature verification failed");
                }
            }
            else if (options.publicKey === undefined) {
                errors.push("Ed25519 verification requires a valid public CryptoKey or PEM");
            }
            else if (!verifyEd25519Base64(input, signature, options.publicKey)) {
                errors.push("Ed25519 signature verification failed");
            }
        }
    }
    return { valid: errors.length === 0, errors };
}
function entryHash(seq, entry) {
    return sha256Hex(canonicalJson({ seq, entry }));
}
function sha256Hex(value) {
    return createHash("sha256").update(value, "utf8").digest("hex");
}
/** Strict canonical JSON: sorted keys, no non-JSON values, no class instances. */
function canonicalJson(value, path = "value") {
    if (value === null)
        return "null";
    if (typeof value === "string")
        return JSON.stringify(value);
    if (typeof value === "boolean")
        return value ? "true" : "false";
    if (typeof value === "number") {
        if (!Number.isFinite(value))
            throw new LabOpsError("AUDIT_EXPORT_INVALID", `${path} must be a finite number`, { path });
        return JSON.stringify(Object.is(value, -0) ? 0 : value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item, index) => canonicalJson(item, `${path}[${index}]`)).join(",")}]`;
    }
    if (typeof value === "object" && value !== null) {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
            throw new LabOpsError("AUDIT_EXPORT_INVALID", `${path} must be a plain JSON object`, { path });
        }
        const record = value;
        return `{${Object.keys(record)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], `${path}.${key}`)}`)
            .join(",")}}`;
    }
    throw new LabOpsError("AUDIT_EXPORT_INVALID", `${path} is not a JSON value`, { path });
}
