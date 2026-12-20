/**
 * Fleet release manifests sealed with canonical-JSON Ed25519 signatures.
 *
 * Ed25519 is the default and required scheme. Legacy shared-key HMAC-SHA256 is
 * accepted only with an explicit `allowLegacyHmac: true` opt-in for migration.
 * Verification resolves a public key directly or through an offline trust store
 * with key rotation and revocation. Artifact distribution (OTA) is deliberately
 * out of scope and remains human-gated.
 */
import { type Ed25519Key } from "../../lab-evidence/src/crypto.js";
import { type LabTrustStore } from "../../lab-evidence/src/trust-store.js";
export declare const FLEET_RELEASE_SCHEMA: "dirgha.lab.fleet-release/1";
export declare const FLEET_RELEASE_SIGNATURE_SCHEME: "ed25519-v1";
export declare const FLEET_RELEASE_LEGACY_HMAC_SCHEME: "hmac-sha256-dev";
export type FleetEd25519Key = Ed25519Key;
export type FleetHmacKey = string | Uint8Array;
export type FleetReleaseScheme = typeof FLEET_RELEASE_SIGNATURE_SCHEME | typeof FLEET_RELEASE_LEGACY_HMAC_SCHEME;
export interface FleetReleaseMember {
    readonly member_id: string;
    readonly workcell_id: string;
    readonly from_version: string;
    readonly to_version: string;
}
export interface FleetReleaseManifest {
    readonly schema: typeof FLEET_RELEASE_SCHEMA;
    readonly release_id: string;
    readonly version: string;
    readonly created_at: string;
    readonly members: readonly FleetReleaseMember[];
    readonly artifact_sha256: string;
    readonly notes?: string;
}
export interface SealedFleetRelease {
    readonly manifest: FleetReleaseManifest;
    readonly scheme: FleetReleaseScheme;
    readonly signature: string;
    readonly key_id?: string;
}
export interface FleetReleaseVerification {
    readonly ok: boolean;
    readonly errors: readonly string[];
}
export interface FleetReleaseSealOptions {
    readonly scheme?: FleetReleaseScheme;
    /** Ed25519 private key (PKCS#8 PEM, Web Crypto CryptoKey or KeyObject). */
    readonly privateKey?: FleetEd25519Key;
    /** Optional trust-store key identifier bound into the signature input. */
    readonly keyId?: string;
    /** Legacy shared HMAC key; requires allowLegacyHmac: true and scheme hmac-sha256-dev. */
    readonly hmacKey?: FleetHmacKey;
    /** Explicit development-only opt-in to legacy HMAC sealing. Default: false. */
    readonly allowLegacyHmac?: boolean;
}
export interface FleetReleaseVerifyOptions {
    readonly publicKey?: FleetEd25519Key;
    readonly trustStore?: LabTrustStore;
    readonly keyId?: string;
    readonly now?: Date | string;
    /** Explicit development-only opt-in to legacy HMAC verification. Default: false. */
    readonly allowLegacyHmac?: boolean;
    readonly hmacKey?: FleetHmacKey;
}
/** Validate the release manifest structure, member identities and semver fields. */
export declare function validateFleetReleaseManifest(raw: unknown): string[];
/**
 * Validate and seal a release manifest. Ed25519 is the default; the returned
 * envelope binds the canonical manifest bytes to a signature.
 */
export declare function sealFleetRelease(manifest: FleetReleaseManifest, options: FleetReleaseSealOptions): SealedFleetRelease;
/**
 * Verify a sealed release without throwing. Ed25519 verification uses a direct
 * public key or an offline trust store; legacy HMAC requires explicit opt-in.
 */
export declare function verifyFleetRelease(sealed: unknown, options?: FleetReleaseVerifyOptions): FleetReleaseVerification;
