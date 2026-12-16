/**
 * Fleet release manifests sealed with canonical-JSON HMAC-SHA256.
 *
 * Sealing is offline and local. The HMAC is a development-grade integrity
 * check over the exact canonical manifest bytes; it authenticates possession of
 * a shared key, not the identity of a publisher. Artifact distribution (OTA) is
 * deliberately out of scope and remains human-gated.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../../lab-evidence/src/canonical.js";
import { FleetError } from "./errors.js";
import { errorMessage, isNonEmptyString, isRecord, isTimestamp, snapshot } from "./internal.js";
import { isSemver } from "./semver.js";

export const FLEET_RELEASE_SCHEMA = "dirgha.lab.fleet-release/1" as const;
export const FLEET_RELEASE_SIGNATURE_SCHEME = "hmac-sha256-dev" as const;

/** Domain separation so a release signature cannot be replayed as another HMAC. */
const FLEET_RELEASE_SIGNATURE_DOMAIN = "dirgha.lab.fleet-release-signature/1" as const;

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

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** Validate the release manifest structure, member identities and semver fields. */
export function validateFleetReleaseManifest(raw: unknown): string[] {
  if (!isRecord(raw)) return ["fleet release manifest must be an object"];
  const errors: string[] = [];
  if (raw.schema !== FLEET_RELEASE_SCHEMA) errors.push(`schema must be ${FLEET_RELEASE_SCHEMA}`);
  if (!isNonEmptyString(raw.release_id)) errors.push("release_id must be a non-empty string");
  if (!isSemver(raw.version)) errors.push("version must be strict semver");
  if (!isTimestamp(raw.created_at)) errors.push("created_at must be an ISO timestamp");
  if (!isSha256(raw.artifact_sha256)) errors.push("artifact_sha256 must be lowercase sha256 hex");
  if (raw.notes !== undefined && !isNonEmptyString(raw.notes)) errors.push("notes must be a non-empty string");

  if (!Array.isArray(raw.members) || raw.members.length === 0) {
    errors.push("members must be a non-empty array");
    return errors;
  }
  const memberIds = new Set<string>();
  const workcellIds = new Set<string>();
  raw.members.forEach((member, index) => {
    if (!isRecord(member)) {
      errors.push(`members[${index}] must be an object`);
      return;
    }
    for (const field of ["member_id", "workcell_id"] as const) {
      if (!isNonEmptyString(member[field])) errors.push(`members[${index}].${field} must be a non-empty string`);
    }
    for (const field of ["from_version", "to_version"] as const) {
      if (!isSemver(member[field])) errors.push(`members[${index}].${field} must be strict semver`);
    }
    if (isNonEmptyString(member.member_id)) {
      if (memberIds.has(member.member_id)) errors.push("member IDs must be unique");
      else memberIds.add(member.member_id);
    }
    if (isNonEmptyString(member.workcell_id)) {
      if (workcellIds.has(member.workcell_id)) errors.push("workcell IDs must be unique");
      else workcellIds.add(member.workcell_id);
    }
  });
  return errors;
}

function hmacKeyBytes(key: FleetHmacKey | undefined): Buffer | null {
  if (typeof key === "string") return key.length > 0 ? Buffer.from(key, "utf8") : null;
  if (key instanceof Uint8Array && key.byteLength > 0) return Buffer.from(key);
  return null;
}

function releaseSignatureInput(manifest: FleetReleaseManifest): string {
  return canonicalJson({ domain: FLEET_RELEASE_SIGNATURE_DOMAIN, manifest });
}

/**
 * Validate and seal a release manifest. The returned envelope binds the
 * canonical manifest bytes to an HMAC-SHA256 signature.
 */
export function sealFleetRelease(manifest: FleetReleaseManifest, options: FleetReleaseSealOptions): SealedFleetRelease {
  const errors = validateFleetReleaseManifest(manifest);
  if (errors.length > 0) {
    throw new FleetError("INVALID_RELEASE", `Invalid fleet release manifest: ${errors.join("; ")}`, { errors });
  }
  const key = hmacKeyBytes(options?.hmacKey);
  if (key === null) throw new FleetError("INVALID_INPUT", "HMAC sealing requires a non-empty key", { field: "hmacKey" });

  const sealedManifest = snapshot(manifest);
  const signature = createHmac("sha256", key).update(releaseSignatureInput(sealedManifest), "utf8").digest("hex");
  return { manifest: sealedManifest, scheme: FLEET_RELEASE_SIGNATURE_SCHEME, signature };
}

/**
 * Verify a sealed release without throwing. Checks the envelope scheme and
 * signature shape, the complete manifest structure, and the HMAC in constant
 * time. Any mutation of the manifest, scheme or signature fails.
 */
export function verifyFleetRelease(sealed: unknown, options: FleetReleaseVerifyOptions = {}): FleetReleaseVerification {
  try {
    if (!isRecord(sealed)) return { ok: false, errors: ["sealed fleet release must be an object"] };
    const errors: string[] = [];
    if (sealed.scheme !== FLEET_RELEASE_SIGNATURE_SCHEME) errors.push(`scheme must be ${FLEET_RELEASE_SIGNATURE_SCHEME}`);
    const signature = sealed.signature;
    if (!isSha256(signature)) errors.push("signature must be lowercase sha256 hex");
    errors.push(...validateFleetReleaseManifest(sealed.manifest).map((error) => `manifest: ${error}`));

    const key = hmacKeyBytes(options.hmacKey);
    if (key === null) errors.push("HMAC verification requires a non-empty hmacKey");
    if (errors.length > 0) return { ok: false, errors };

    const expected = createHmac("sha256", key!)
      .update(releaseSignatureInput(sealed.manifest as FleetReleaseManifest), "utf8")
      .digest();
    const supplied = Buffer.from(signature as string, "hex");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      errors.push("HMAC signature verification failed");
    }
    return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
  } catch (error) {
    // Malformed runtime values must never turn a verification decision into an exception.
    return { ok: false, errors: [`VERIFICATION_FAILED: ${errorMessage(error)}`] };
  }
}
