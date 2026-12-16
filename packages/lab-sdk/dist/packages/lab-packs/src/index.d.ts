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
