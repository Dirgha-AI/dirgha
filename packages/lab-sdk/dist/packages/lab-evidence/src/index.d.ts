/**
 * Offline campaign evidence construction and fail-closed verification.
 *
 * Uses only node:crypto and the frozen lab contracts. Signing is synchronous;
 * Ed25519 Web Crypto Keys are converted through Node's KeyObject API.
 * Ed25519 is the default signing scheme. `unsigned-dev` is accepted only with
 * an explicit opt-in and is always reported as development-only trust.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type CampaignEvent, type CampaignEvidenceBundle, type CampaignReceipt, type CampaignSignatureScheme, type LabRawArtifact } from "../../lab-contracts/src/index.js";
import { type Ed25519Key } from "./crypto.js";
import { type LabTrustStore } from "./trust-store.js";
export { canonicalJson, sha256CanonicalJson } from "./canonical.js";
export { isCanonicalEd25519Signature, privateEd25519Key, publicEd25519Key, publicKeyPemFromPrivate, signEd25519Base64, verifyEd25519Base64, type Ed25519Key, } from "./crypto.js";
export { TRUST_KEY_STATUSES, TRUST_STORE_SCHEMA, resolveTrustedEd25519Keys, validateTrustStore, type LabTrustStore, type TrustKeyStatus, type TrustStoreKey, type TrustedKey, } from "./trust-store.js";
export { parsePrivateEd25519Key, parsePublicEd25519Key, signEd25519Message, verifyEd25519Message, } from "./signing.js";
export type HmacKey = string | Uint8Array;
export interface CampaignSealOptions {
    /** Defaults to `ed25519-v1`; `unsigned-dev` is explicit development-only opt-in. */
    readonly scheme?: CampaignSignatureScheme;
    readonly key?: HmacKey | Ed25519Key;
    /** Optional trust-store key identifier, bound into the signed receipt. */
    readonly keyId?: string;
}
export interface CampaignVerificationOptions {
    readonly hmacKey?: HmacKey;
    readonly publicKey?: Ed25519Key;
    readonly trustStore?: LabTrustStore;
    readonly keyId?: string;
    /** Verification time for trust-store validity windows. */
    readonly now?: Date | string;
    readonly allowUnsigned?: boolean;
}
export interface CampaignVerificationResult {
    readonly ok: boolean;
    /** The verified scheme, or null when no trustworthy receipt was verified. */
    readonly trust: CampaignSignatureScheme | null;
    readonly errors: readonly string[];
}
/**
 * Append-only campaign evidence. Inputs are snapshotted and returned bundles
 * are immutable. Every append and artifact attachment is refused after sealing.
 */
export declare class CampaignEvidence {
    private readonly manifest;
    private readonly manifestHash;
    private readonly events;
    private readonly artifacts;
    private receipt;
    constructor(manifestInput: unknown);
    private assertOpen;
    append(type: string, payload: Readonly<Record<string, unknown>>): CampaignEvent;
    attachArtifact(artifact: {
        readonly sha256: string;
        readonly uri?: string;
        readonly media_type?: string;
    }): LabRawArtifact;
    seal(options?: CampaignSealOptions): CampaignReceipt;
    toBundle(): CampaignEvidenceBundle;
}
/** Derive the public verification key from a private signing key for self-checks. */
export declare function verificationKeyForSeal(seal: CampaignSealOptions): Ed25519Key | undefined;
/** Verify structure, canonical hashes, append cursor, artifacts and signature. */
export declare function verifyCampaignBundle(bundleInput: unknown, options?: CampaignVerificationOptions): CampaignVerificationResult;
