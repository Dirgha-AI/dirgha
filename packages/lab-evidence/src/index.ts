/**
 * Offline campaign evidence construction and fail-closed verification.
 *
 * Uses only node:crypto and the frozen lab contracts. Signing is synchronous;
 * Ed25519 Web Crypto Keys are converted through Node's KeyObject API.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  KeyObject,
  sign,
  timingSafeEqual,
  verify,
  type webcrypto,
} from "node:crypto";
import {
  CAMPAIGN_BUNDLE_SCHEMA,
  CAMPAIGN_MANIFEST_SCHEMA,
  CAMPAIGN_RECEIPT_SCHEMA,
  validateCampaignBundle,
  type CampaignEvent,
  type CampaignEvidenceBundle,
  type CampaignManifest,
  type CampaignReceipt,
  type CampaignSignatureScheme,
  type LabRawArtifact,
} from "../../lab-contracts/src/index.js";
import { canonicalJson, canonicalSnapshot, deepFreeze, sha256, sha256CanonicalJson } from "./canonical.js";

export { canonicalJson, sha256CanonicalJson } from "./canonical.js";

export type HmacKey = string | Uint8Array;
export type Ed25519Key = string | webcrypto.CryptoKey;

export interface CampaignSealOptions {
  readonly scheme: CampaignSignatureScheme;
  readonly key?: HmacKey | Ed25519Key;
}

export interface CampaignVerificationOptions {
  readonly hmacKey?: HmacKey;
  readonly publicKey?: Ed25519Key;
  readonly allowUnsigned?: boolean;
}

export interface CampaignVerificationResult {
  readonly ok: boolean;
  /** The verified scheme, or null when no trustworthy receipt was verified. */
  readonly trust: CampaignSignatureScheme | null;
  readonly errors: readonly string[];
}

const SIGNATURE_DOMAIN = "dirgha.lab.campaign-evidence-receipt/1";
const SIGNATURE_SCHEMES: readonly CampaignSignatureScheme[] = ["unsigned-dev", "hmac-sha256-dev", "ed25519-v1"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hmacBytes(key: HmacKey | undefined): Uint8Array | null {
  if (typeof key === "string") return key.length > 0 ? Buffer.from(key, "utf8") : null;
  if (key instanceof Uint8Array && key.byteLength > 0) return key;
  return null;
}

function privateEd25519Key(key: Ed25519Key | undefined): KeyObject | null {
  try {
    if (typeof key === "string") {
      if (!key.startsWith("-----BEGIN PRIVATE KEY-----")) return null;
      const parsed = createPrivateKey(key);
      return parsed.asymmetricKeyType === "ed25519" ? parsed : null;
    }
    if (key?.algorithm.name !== "Ed25519" || key.type !== "private" || !key.usages.includes("sign")) return null;
    const parsed = KeyObject.from(key);
    return parsed.type === "private" && parsed.asymmetricKeyType === "ed25519" ? parsed : null;
  } catch {
    return null;
  }
}

function publicEd25519Key(key: Ed25519Key | undefined): KeyObject | null {
  try {
    if (typeof key === "string") {
      if (!key.startsWith("-----BEGIN PUBLIC KEY-----")) return null;
      const parsed = createPublicKey(key);
      return parsed.asymmetricKeyType === "ed25519" ? parsed : null;
    }
    if (key?.algorithm.name !== "Ed25519" || key.type !== "public" || !key.usages.includes("verify")) return null;
    const parsed = KeyObject.from(key);
    return parsed.type === "public" && parsed.asymmetricKeyType === "ed25519" ? parsed : null;
  } catch {
    return null;
  }
}

function eventHashBody(event: object): Record<string, unknown> {
  const body: Record<string, unknown> = { ...event };
  delete body.hash;
  return body;
}

function receiptSignatureInput(receipt: object, artifacts: readonly LabRawArtifact[]): string {
  const boundReceipt: Record<string, unknown> = { ...receipt };
  delete boundReceipt.signature;
  return canonicalJson({ domain: SIGNATURE_DOMAIN, receipt: boundReceipt, artifacts });
}

function signatureBytes(raw: string, scheme: CampaignSignatureScheme): Buffer | null {
  if (scheme === "hmac-sha256-dev") {
    return /^[a-f0-9]{64}$/.test(raw) ? Buffer.from(raw, "hex") : null;
  }
  if (!/^[A-Za-z0-9+/]{86}==$/.test(raw)) return null;
  const bytes = Buffer.from(raw, "base64");
  return bytes.length === 64 && bytes.toString("base64") === raw ? bytes : null;
}

function validateArtifacts(artifacts: readonly LabRawArtifact[], errors: string[]): void {
  artifacts.forEach((artifact, index) => {
    const path = `artifacts[${index}]`;
    if (!isRecord(artifact)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (artifact.uri !== undefined && !isNonEmptyString(artifact.uri)) errors.push(`${path}.uri must be a non-empty string`);
    if (artifact.media_type !== undefined && !isNonEmptyString(artifact.media_type)) {
      errors.push(`${path}.media_type must be a non-empty string`);
    }
  });
}

function failure(errors: string[]): CampaignVerificationResult {
  return { ok: false, trust: null, errors };
}

/**
 * Append-only campaign evidence. Inputs are snapshotted and returned bundles
 * are immutable. Every append and artifact attachment is refused after sealing.
 */
export class CampaignEvidence {
  private readonly manifest: CampaignManifest;
  private readonly manifestHash: string;
  private readonly events: CampaignEvent[] = [];
  private readonly artifacts: LabRawArtifact[] = [];
  private receipt: CampaignReceipt | null = null;

  constructor(manifestInput: unknown) {
    const manifestErrors = validateCampaignBundle({
      schema: CAMPAIGN_BUNDLE_SCHEMA,
      manifest: manifestInput,
      events: [],
      receipt: {
        schema: CAMPAIGN_RECEIPT_SCHEMA,
        campaign_id: isRecord(manifestInput) ? manifestInput.campaign_id : "",
        manifest_sha256: "0".repeat(64),
        head_hash: "0".repeat(64),
        last_seq: 0,
        scheme: "unsigned-dev",
        signature: null,
        issued_at: new Date(0).toISOString(),
      },
      artifacts: [],
    }).filter((error) => error.startsWith("manifest:"));
    if (manifestErrors.length > 0) throw new Error(`Invalid campaign manifest: ${manifestErrors.join("; ")}`);
    this.manifest = deepFreeze(canonicalSnapshot(manifestInput as CampaignManifest, "manifest"));
    this.manifestHash = sha256CanonicalJson(this.manifest, "manifest");
  }

  private assertOpen(): void {
    if (this.receipt !== null) throw new Error("Campaign evidence is sealed");
  }

  append(type: string, payload: Readonly<Record<string, unknown>>): CampaignEvent {
    this.assertOpen();
    if (!isNonEmptyString(type)) throw new Error("Event type must be a non-empty string");
    if (!isRecord(payload)) throw new Error("Event payload must be an object");
    const previousHash = this.events.at(-1)?.hash ?? this.manifestHash;
    const eventBody = deepFreeze(canonicalSnapshot({
      seq: this.events.length,
      ts: new Date().toISOString(),
      type,
      payload,
      prev_hash: previousHash,
    }, "event"));
    const event = deepFreeze({ ...eventBody, hash: sha256CanonicalJson(eventBody, "event") });
    this.events.push(event);
    return event;
  }

  attachArtifact(artifact: { readonly sha256: string; readonly uri?: string; readonly media_type?: string }): LabRawArtifact {
    this.assertOpen();
    if (!isRecord(artifact) || typeof artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(artifact.sha256)) {
      throw new Error("Artifact sha256 must be lowercase sha256 hex");
    }
    if (artifact.uri !== undefined && !isNonEmptyString(artifact.uri)) throw new Error("Artifact uri must be a non-empty string");
    if (artifact.media_type !== undefined && !isNonEmptyString(artifact.media_type)) {
      throw new Error("Artifact media_type must be a non-empty string");
    }
    const snapshot = deepFreeze(canonicalSnapshot(artifact, "artifact"));
    this.artifacts.push(snapshot);
    return snapshot;
  }

  seal(options: CampaignSealOptions): CampaignReceipt {
    if (this.receipt !== null) throw new Error("Campaign evidence is already sealed");
    if (!SIGNATURE_SCHEMES.includes(options.scheme)) throw new Error("Unknown signature scheme");

    let signature: string | null = null;
    if (options.scheme === "hmac-sha256-dev") {
      const key = hmacBytes(options.key as HmacKey | undefined);
      if (key === null) throw new Error("HMAC sealing requires a non-empty key");
      signature = "";
    } else if (options.scheme === "ed25519-v1") {
      if (privateEd25519Key(options.key as Ed25519Key | undefined) === null) {
        throw new Error("Ed25519 sealing requires a valid private CryptoKey or PEM");
      }
      signature = "";
    }

    const unsignedReceipt = deepFreeze({
      schema: CAMPAIGN_RECEIPT_SCHEMA,
      campaign_id: this.manifest.campaign_id,
      manifest_sha256: this.manifestHash,
      head_hash: this.events.at(-1)?.hash ?? this.manifestHash,
      // Final event index, matching the core Science envelope convention.
      last_seq: this.events.length === 0 ? 0 : this.events.length - 1,
      scheme: options.scheme,
      issued_at: new Date().toISOString(),
    });
    const input = receiptSignatureInput(unsignedReceipt, this.artifacts);
    if (options.scheme === "hmac-sha256-dev") {
      signature = createHmac("sha256", hmacBytes(options.key as HmacKey)!).update(input, "utf8").digest("hex");
    } else if (options.scheme === "ed25519-v1") {
      signature = sign(null, Buffer.from(input, "utf8"), privateEd25519Key(options.key as Ed25519Key)!).toString("base64");
    }

    this.receipt = deepFreeze({ ...unsignedReceipt, signature });
    return this.receipt;
  }

  toBundle(): CampaignEvidenceBundle {
    if (this.receipt === null) throw new Error("Campaign evidence must be sealed before export");
    return deepFreeze({
      schema: CAMPAIGN_BUNDLE_SCHEMA,
      manifest: this.manifest,
      events: [...this.events],
      receipt: this.receipt,
      artifacts: [...this.artifacts],
    });
  }
}

/** Verify structure, canonical hashes, append cursor, artifacts and signature. */
export function verifyCampaignBundle(
  bundleInput: unknown,
  options: CampaignVerificationOptions = {},
): CampaignVerificationResult {
  try {
    const errors = validateCampaignBundle(bundleInput);
    if (errors.length > 0) return failure(errors);
    const bundle = bundleInput as CampaignEvidenceBundle;
    validateArtifacts(bundle.artifacts, errors);
    if (errors.length > 0) return failure(errors);

    let manifestHash: string;
    try {
      manifestHash = sha256CanonicalJson(bundle.manifest, "manifest");
    } catch (error) {
      return failure([`INVALID_MANIFEST_JSON: ${error instanceof Error ? error.message : String(error)}`]);
    }
    if (bundle.receipt.manifest_sha256 !== manifestHash) errors.push("manifest_sha256 does not match the canonical manifest hash");

    let previousHash = manifestHash;
    let headHash = manifestHash;
    bundle.events.forEach((event, index) => {
      if (event.prev_hash !== previousHash) errors.push(`events[${index}].prev_hash does not match the preceding hash`);
      let expectedHash: string;
      try {
        expectedHash = sha256CanonicalJson(eventHashBody(event), `events[${index}]`);
      } catch (error) {
        errors.push(`INVALID_EVENT_JSON events[${index}]: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (event.hash !== expectedHash) errors.push(`events[${index}].hash does not match its canonical event hash`);
      previousHash = event.hash;
      headHash = event.hash;
    });
    if (bundle.receipt.head_hash !== headHash) errors.push("receipt.head_hash does not match the event chain head");
    const expectedLastSeq = bundle.events.length === 0 ? 0 : bundle.events.length - 1;
    if (bundle.receipt.last_seq !== expectedLastSeq) errors.push("receipt.last_seq must equal the final event index");

    const scheme = bundle.receipt.scheme;
    if (scheme === "unsigned-dev") {
      if (options.allowUnsigned !== true) errors.push("unsigned-dev evidence requires explicit allowUnsigned acceptance");
      if (errors.length === 0) return { ok: true, trust: scheme, errors: [] };
      return failure(errors);
    }
    if (scheme === "hmac-sha256-dev") {
      const key = hmacBytes(options.hmacKey);
      if (key === null) return failure([...errors, "HMAC verification requires a non-empty hmacKey"]);
      const supplied = signatureBytes(bundle.receipt.signature ?? "", scheme);
      if (supplied === null) return failure([...errors, "HMAC signature must be lowercase sha256 hex"]);
      const expected = createHmac("sha256", key).update(receiptSignatureInput(bundle.receipt, bundle.artifacts), "utf8").digest();
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) errors.push("HMAC signature verification failed");
    } else if (scheme === "ed25519-v1") {
      const key = publicEd25519Key(options.publicKey);
      if (key === null) return failure([...errors, "Ed25519 verification requires a valid public CryptoKey or PEM"]);
      const supplied = signatureBytes(bundle.receipt.signature ?? "", scheme);
      if (supplied === null) return failure([...errors, "Ed25519 signature must be canonical base64 for 64 bytes"]);
      if (!verify(null, Buffer.from(receiptSignatureInput(bundle.receipt, bundle.artifacts), "utf8"), key, supplied)) {
        errors.push("Ed25519 signature verification failed");
      }
    } else {
      return failure([...errors, "Unknown signature scheme"]);
    }

    return errors.length === 0 ? { ok: true, trust: scheme, errors: [] } : failure(errors);
  } catch (error) {
    // Malformed runtime values (getters, proxies, invalid key material, etc.)
    // must never turn a verification decision into an exception.
    return failure([`VERIFICATION_FAILED: ${error instanceof Error ? error.message : String(error)}`]);
  }
}
