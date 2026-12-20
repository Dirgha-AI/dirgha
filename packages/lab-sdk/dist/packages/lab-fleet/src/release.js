/**
 * Fleet release manifests sealed with canonical-JSON Ed25519 signatures.
 *
 * Ed25519 is the default and required scheme. Legacy shared-key HMAC-SHA256 is
 * accepted only with an explicit `allowLegacyHmac: true` opt-in for migration.
 * Verification resolves a public key directly or through an offline trust store
 * with key rotation and revocation. Artifact distribution (OTA) is deliberately
 * out of scope and remains human-gated.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../../lab-evidence/src/canonical.js";
import { isCanonicalEd25519Signature, privateEd25519Key, publicEd25519Key, signEd25519Base64, verifyEd25519Base64, } from "../../lab-evidence/src/crypto.js";
import { resolveTrustedEd25519Keys, } from "../../lab-evidence/src/trust-store.js";
import { FleetError } from "./errors.js";
import { errorMessage, isNonEmptyString, isRecord, isTimestamp, snapshot } from "./internal.js";
import { isSemver } from "./semver.js";
export const FLEET_RELEASE_SCHEMA = "dirgha.lab.fleet-release/1";
export const FLEET_RELEASE_SIGNATURE_SCHEME = "ed25519-v1";
export const FLEET_RELEASE_LEGACY_HMAC_SCHEME = "hmac-sha256-dev";
/** Domain separation so a release signature cannot be replayed as another signature. */
const FLEET_RELEASE_SIGNATURE_DOMAIN = "dirgha.lab.fleet-release-signature/2";
const FLEET_RELEASE_LEGACY_HMAC_DOMAIN = "dirgha.lab.fleet-release-signature/1";
function isSha256(value) {
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
/** Validate the release manifest structure, member identities and semver fields. */
export function validateFleetReleaseManifest(raw) {
    if (!isRecord(raw))
        return ["fleet release manifest must be an object"];
    const errors = [];
    if (raw.schema !== FLEET_RELEASE_SCHEMA)
        errors.push(`schema must be ${FLEET_RELEASE_SCHEMA}`);
    if (!isNonEmptyString(raw.release_id))
        errors.push("release_id must be a non-empty string");
    if (!isSemver(raw.version))
        errors.push("version must be strict semver");
    if (!isTimestamp(raw.created_at))
        errors.push("created_at must be an ISO timestamp");
    if (!isSha256(raw.artifact_sha256))
        errors.push("artifact_sha256 must be lowercase sha256 hex");
    if (raw.notes !== undefined && !isNonEmptyString(raw.notes))
        errors.push("notes must be a non-empty string");
    if (!Array.isArray(raw.members) || raw.members.length === 0) {
        errors.push("members must be a non-empty array");
        return errors;
    }
    const memberIds = new Set();
    const workcellIds = new Set();
    raw.members.forEach((member, index) => {
        if (!isRecord(member)) {
            errors.push(`members[${index}] must be an object`);
            return;
        }
        for (const field of ["member_id", "workcell_id"]) {
            if (!isNonEmptyString(member[field]))
                errors.push(`members[${index}].${field} must be a non-empty string`);
        }
        for (const field of ["from_version", "to_version"]) {
            if (!isSemver(member[field]))
                errors.push(`members[${index}].${field} must be strict semver`);
        }
        if (isNonEmptyString(member.member_id)) {
            if (memberIds.has(member.member_id))
                errors.push("member IDs must be unique");
            else
                memberIds.add(member.member_id);
        }
        if (isNonEmptyString(member.workcell_id)) {
            if (workcellIds.has(member.workcell_id))
                errors.push("workcell IDs must be unique");
            else
                workcellIds.add(member.workcell_id);
        }
    });
    return errors;
}
function hmacKeyBytes(key) {
    if (typeof key === "string")
        return key.length > 0 ? Buffer.from(key, "utf8") : null;
    if (key instanceof Uint8Array && key.byteLength > 0)
        return Buffer.from(key);
    return null;
}
function releaseSignatureInput(manifest, keyId) {
    return canonicalJson({
        domain: FLEET_RELEASE_SIGNATURE_DOMAIN,
        scheme: FLEET_RELEASE_SIGNATURE_SCHEME,
        ...(keyId === undefined ? {} : { key_id: keyId }),
        manifest,
    });
}
function legacyHmacInput(manifest) {
    return canonicalJson({ domain: FLEET_RELEASE_LEGACY_HMAC_DOMAIN, manifest });
}
/**
 * Validate and seal a release manifest. Ed25519 is the default; the returned
 * envelope binds the canonical manifest bytes to a signature.
 */
export function sealFleetRelease(manifest, options) {
    const errors = validateFleetReleaseManifest(manifest);
    if (errors.length > 0) {
        throw new FleetError("INVALID_RELEASE", `Invalid fleet release manifest: ${errors.join("; ")}`, { errors });
    }
    if (options === null || typeof options !== "object") {
        throw new FleetError("INVALID_INPUT", "seal options are required");
    }
    const scheme = options.scheme ?? FLEET_RELEASE_SIGNATURE_SCHEME;
    if (options.keyId !== undefined && !isNonEmptyString(options.keyId)) {
        throw new FleetError("INVALID_INPUT", "keyId must be a non-empty string", { field: "keyId" });
    }
    const sealedManifest = snapshot(manifest);
    if (scheme === FLEET_RELEASE_SIGNATURE_SCHEME) {
        if (privateEd25519Key(options.privateKey) === null) {
            throw new FleetError("INVALID_INPUT", "Ed25519 sealing requires a valid private CryptoKey or PKCS#8 PEM in privateKey", { field: "privateKey" });
        }
        const signature = signEd25519Base64(releaseSignatureInput(sealedManifest, options.keyId), options.privateKey);
        return {
            manifest: sealedManifest,
            scheme,
            ...(options.keyId === undefined ? {} : { key_id: options.keyId }),
            signature,
        };
    }
    if (scheme === FLEET_RELEASE_LEGACY_HMAC_SCHEME) {
        if (options.allowLegacyHmac !== true) {
            throw new FleetError("INVALID_INPUT", "legacy hmac-sha256-dev sealing requires explicit allowLegacyHmac acceptance; Ed25519 is the default", { field: "allowLegacyHmac" });
        }
        const key = hmacKeyBytes(options.hmacKey);
        if (key === null)
            throw new FleetError("INVALID_INPUT", "HMAC sealing requires a non-empty key", { field: "hmacKey" });
        const signature = createHmac("sha256", key).update(legacyHmacInput(sealedManifest), "utf8").digest("hex");
        return { manifest: sealedManifest, scheme, signature };
    }
    throw new FleetError("INVALID_INPUT", "Unknown fleet release signature scheme", { field: "scheme" });
}
/**
 * Verify a sealed release without throwing. Ed25519 verification uses a direct
 * public key or an offline trust store; legacy HMAC requires explicit opt-in.
 */
export function verifyFleetRelease(sealed, options = {}) {
    try {
        if (!isRecord(sealed))
            return { ok: false, errors: ["sealed fleet release must be an object"] };
        const errors = [];
        const scheme = sealed.scheme;
        if (scheme !== FLEET_RELEASE_SIGNATURE_SCHEME && scheme !== FLEET_RELEASE_LEGACY_HMAC_SCHEME) {
            errors.push(`scheme must be ${FLEET_RELEASE_SIGNATURE_SCHEME}`);
        }
        if (sealed.key_id !== undefined && !isNonEmptyString(sealed.key_id)) {
            errors.push("key_id must be a non-empty string");
        }
        const signature = sealed.signature;
        if (scheme === FLEET_RELEASE_LEGACY_HMAC_SCHEME) {
            if (!isSha256(signature))
                errors.push("signature must be lowercase sha256 hex");
        }
        else if (!isCanonicalEd25519Signature(signature)) {
            errors.push("signature must be canonical base64 for 64 bytes");
        }
        errors.push(...validateFleetReleaseManifest(sealed.manifest).map((error) => `manifest: ${error}`));
        if (scheme === FLEET_RELEASE_LEGACY_HMAC_SCHEME) {
            if (options.allowLegacyHmac !== true) {
                errors.push("legacy hmac-sha256-dev fleet release requires explicit allowLegacyHmac acceptance");
            }
            else {
                const key = hmacKeyBytes(options.hmacKey);
                if (key === null)
                    errors.push("HMAC verification requires a non-empty hmacKey");
                if (errors.length > 0)
                    return { ok: false, errors };
                const expected = createHmac("sha256", key)
                    .update(legacyHmacInput(sealed.manifest), "utf8")
                    .digest();
                const supplied = Buffer.from(signature, "hex");
                if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
                    errors.push("HMAC signature verification failed");
                }
                return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
            }
        }
        else if (scheme === FLEET_RELEASE_SIGNATURE_SCHEME) {
            if (options.trustStore !== undefined) {
                const keyId = options.keyId ?? (isNonEmptyString(sealed.key_id) ? sealed.key_id : undefined);
                const resolution = resolveTrustedEd25519Keys(options.trustStore, {
                    ...(keyId === undefined ? {} : { keyId }),
                    ...(options.now === undefined ? {} : { now: options.now }),
                });
                if (resolution.errors.length > 0)
                    errors.push(...resolution.errors);
                if (errors.length > 0)
                    return { ok: false, errors };
                const input = releaseSignatureInput(sealed.manifest, sealed.key_id);
                const verified = resolution.keys.some((entry) => verifyEd25519Base64(input, signature, entry.key));
                if (!verified)
                    errors.push("Ed25519 signature verification failed");
            }
            else {
                if (publicEd25519Key(options.publicKey) === null) {
                    errors.push("Ed25519 verification requires a valid public CryptoKey or PEM");
                }
                if (errors.length > 0)
                    return { ok: false, errors };
                const input = releaseSignatureInput(sealed.manifest, sealed.key_id);
                if (!verifyEd25519Base64(input, signature, options.publicKey)) {
                    errors.push("Ed25519 signature verification failed");
                }
            }
            return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
        }
        return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
    }
    catch (error) {
        // Malformed runtime values must never turn a verification decision into an exception.
        return { ok: false, errors: [`VERIFICATION_FAILED: ${errorMessage(error)}`] };
    }
}
