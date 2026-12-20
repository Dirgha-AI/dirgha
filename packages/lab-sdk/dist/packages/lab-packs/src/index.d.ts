/**
 * Offline Dirgha Lab protocol-pack manifests, review, and local submissions.
 *
 * A passing review establishes structural validity and optional workcell
 * compilability only. It is not scientific validation, a licence grant, a
 * safety approval, or permission to execute physical actions.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type LabProtocol, type LabWorkcell } from "../../lab-contracts/src/index.js";
import { type Ed25519Key } from "../../lab-evidence/src/index.js";
export declare const PROTOCOL_PACK_SCHEMA: "dirgha.lab.protocol-pack/1";
export declare const PROTOCOL_PACK_REVIEW_SCHEMA: "dirgha.lab.protocol-pack-review/1";
export declare const PROTOCOL_PACK_SUBMISSION_SCHEMA: "dirgha.lab.protocol-pack-submission/1";
export interface ProtocolPackManifest {
    readonly schema: typeof PROTOCOL_PACK_SCHEMA;
    readonly pack_id: string;
    readonly version: string;
    readonly name: string;
    readonly description: string;
    readonly license: string;
    readonly authors: readonly string[];
    readonly protocols: readonly LabProtocol[];
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface ProtocolPackReviewOptions {
    /** When supplied, every protocol is compiled against every workcell. */
    readonly workcells?: readonly LabWorkcell[];
}
export interface ProtocolPackReviewCheck {
    readonly id: string;
    readonly status: "passed" | "failed" | "skipped";
    readonly details: readonly string[];
}
export interface ProtocolPackReview {
    readonly schema: typeof PROTOCOL_PACK_REVIEW_SCHEMA;
    readonly pack: {
        readonly pack_id: string;
        readonly version: string;
    };
    readonly manifest_sha256: string;
    readonly passed: boolean;
    readonly summary: {
        readonly total: number;
        readonly passed: number;
        readonly failed: number;
        readonly skipped: number;
    };
    readonly checks: readonly ProtocolPackReviewCheck[];
}
export interface ProtocolPackSubmissionOptions extends ProtocolPackReviewOptions {
}
export interface ProtocolPackSubmission {
    readonly schema: typeof PROTOCOL_PACK_SUBMISSION_SCHEMA;
    readonly manifest: ProtocolPackManifest;
    readonly manifest_sha256: string;
    readonly review: ProtocolPackReview;
    readonly status: "ready-for-review" | "rejected";
}
export type ProtocolPackLoadErrorCode = "FILE_NOT_FOUND" | "READ_FAILED" | "MALFORMED_JSON" | "INVALID_MANIFEST";
/** Typed loader failure; diagnostics never include file contents. */
export declare class ProtocolPackLoadError extends Error {
    readonly code: ProtocolPackLoadErrorCode;
    readonly path: string;
    readonly errors: readonly string[];
    constructor(code: ProtocolPackLoadErrorCode, path: string, errors?: readonly string[]);
}
/** Structural validation; protocol semantics are delegated to validateProtocol. */
export declare function validateProtocolPackManifest(raw: unknown): string[];
/** Load and validate a UTF-8 JSON protocol pack from the local filesystem. */
export declare function loadProtocolPack(path: string): ProtocolPackManifest;
/**
 * Deterministically review a manifest and optionally compile every protocol
 * against every supplied workcell. This function performs no I/O or execution.
 */
export declare function reviewProtocolPack(manifest: ProtocolPackManifest, options?: ProtocolPackReviewOptions): ProtocolPackReview;
/** Create a deterministic local bundle. This never submits or contacts a service. */
export declare function createProtocolPackSubmission(manifest: ProtocolPackManifest, options?: ProtocolPackSubmissionOptions): ProtocolPackSubmission;
/** Validate report shape, stable check identity, and internal count consistency. */
export declare function validateProtocolPackReview(raw: unknown): string[];
/** Validate a local submission bundle and its manifest/hash/review consistency. */
export declare function validateProtocolPackSubmission(raw: unknown): string[];
export declare const SIGNED_PROTOCOL_PACK_SCHEMA: "dirgha.lab.protocol-pack-signed/1";
export declare const PROTOCOL_PACK_SIGNATURE_DOMAIN: "dirgha.lab.protocol-pack-signature/1";
export declare const PROTOCOL_PACK_SIGNATURE_SCHEME: "ed25519-v1";
export interface ProtocolPackVersionMetadata {
    readonly pack_id: string;
    readonly pack_version: string;
    readonly manifest_schema: typeof PROTOCOL_PACK_SCHEMA;
    readonly protocol_count: number;
}
export interface ProtocolPackSignature {
    readonly scheme: typeof PROTOCOL_PACK_SIGNATURE_SCHEME;
    readonly key_id: string | null;
    readonly value: string;
}
export interface SignedProtocolPack {
    readonly schema: typeof SIGNED_PROTOCOL_PACK_SCHEMA;
    readonly format_version: 1;
    readonly manifest: ProtocolPackManifest;
    readonly manifest_sha256: string;
    readonly version_metadata: ProtocolPackVersionMetadata;
    readonly signature: ProtocolPackSignature;
}
export interface SignProtocolPackOptions {
    readonly key: Ed25519Key;
    readonly key_id?: string;
}
export interface VerifySignedProtocolPackOptions {
    readonly publicKey: Ed25519Key;
}
export interface SignedProtocolPackVerification {
    readonly ok: boolean;
    readonly errors: readonly string[];
    readonly manifest_sha256: string | null;
}
export type ProtocolPackSigningErrorCode = "INVALID_MANIFEST" | "INVALID_KEY_ID" | "INVALID_SIGNING_KEY";
export declare class ProtocolPackSigningError extends Error {
    readonly code: ProtocolPackSigningErrorCode;
    readonly errors: readonly string[];
    constructor(code: ProtocolPackSigningErrorCode, message: string, errors?: readonly string[]);
}
/**
 * Sign a protocol pack manifest with Ed25519. The signed envelope binds the
 * canonical manifest hash and version metadata deterministically.
 */
export declare function signProtocolPack(manifest: ProtocolPackManifest, options: SignProtocolPackOptions): SignedProtocolPack;
/** Deterministic canonical JSON serialization of a signed pack envelope. */
export declare function serializeSignedProtocolPack(pack: SignedProtocolPack): string;
/** Structural validation of a signed pack envelope (no signature check). */
export declare function validateSignedProtocolPack(raw: unknown): string[];
/**
 * Verify a signed protocol pack envelope fail-closed. Rejects tampered
 * manifests, mismatched version metadata, malformed signatures, and wrong keys.
 */
export declare function verifySignedProtocolPack(raw: unknown, options: VerifySignedProtocolPackOptions): SignedProtocolPackVerification;
