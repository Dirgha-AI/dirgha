/**
 * Fleet release manifests sealed with canonical-JSON HMAC-SHA256.
 *
 * Sealing is offline and local. The HMAC is a development-grade integrity
 * check over the exact canonical manifest bytes; it authenticates possession of
 * a shared key, not the identity of a publisher. Artifact distribution (OTA) is
 * deliberately out of scope and remains human-gated.
 */
export declare const FLEET_RELEASE_SCHEMA: "dirgha.lab.fleet-release/1";
export declare const FLEET_RELEASE_SIGNATURE_SCHEME: "hmac-sha256-dev";
export type FleetHmacKey = string | Uint8Array;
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
    readonly scheme: typeof FLEET_RELEASE_SIGNATURE_SCHEME;
    readonly signature: string;
}
export interface FleetReleaseVerification {
    readonly ok: boolean;
    readonly errors: readonly string[];
}
export interface FleetReleaseSealOptions {
    readonly hmacKey: FleetHmacKey;
}
export interface FleetReleaseVerifyOptions {
    readonly hmacKey?: FleetHmacKey;
}
/** Validate the release manifest structure, member identities and semver fields. */
export declare function validateFleetReleaseManifest(raw: unknown): string[];
/**
 * Validate and seal a release manifest. The returned envelope binds the
 * canonical manifest bytes to an HMAC-SHA256 signature.
 */
export declare function sealFleetRelease(manifest: FleetReleaseManifest, options: FleetReleaseSealOptions): SealedFleetRelease;
/**
 * Verify a sealed release without throwing. Checks the envelope scheme and
 * signature shape, the complete manifest structure, and the HMAC in constant
 * time. Any mutation of the manifest, scheme or signature fails.
 */
export declare function verifyFleetRelease(sealed: unknown, options?: FleetReleaseVerifyOptions): FleetReleaseVerification;
