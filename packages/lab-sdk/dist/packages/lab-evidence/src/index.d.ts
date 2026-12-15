/**
 * Offline campaign evidence construction and fail-closed verification.
 *
 * Uses only node:crypto and the frozen lab contracts. Signing is synchronous;
 * Ed25519 Web Crypto Keys are converted through Node's KeyObject API.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type webcrypto } from "node:crypto";
import { type CampaignEvent, type CampaignEvidenceBundle, type CampaignReceipt, type CampaignSignatureScheme, type LabRawArtifact } from "../../lab-contracts/src/index.js";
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
    seal(options: CampaignSealOptions): CampaignReceipt;
    toBundle(): CampaignEvidenceBundle;
}
/** Verify structure, canonical hashes, append cursor, artifacts and signature. */
export declare function verifyCampaignBundle(bundleInput: unknown, options?: CampaignVerificationOptions): CampaignVerificationResult;
