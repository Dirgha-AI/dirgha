/**
 * Versioned artifact contracts for local Dirgha Lab stores.
 *
 * An artifact is a content-addressed record: `artifact_id` and `sha256` are
 * the lowercase SHA-256 of the stored bytes and `bytes` is their length. The
 * validators are structural only; they do not re-hash content (the store that
 * writes the bytes does that) and they are not a safety certification.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export declare const LAB_ARTIFACT_SCHEMA: "dirgha.lab.artifact/1";
export declare const LAB_ARTIFACT_INDEX_SCHEMA: "dirgha.lab.artifact-index/1";
export interface LabArtifact {
    readonly schema: typeof LAB_ARTIFACT_SCHEMA;
    /** Lowercase SHA-256 hex of the stored bytes; also the store key. */
    readonly artifact_id: string;
    readonly kind: string;
    readonly media_type: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly created_at: string;
    readonly producer: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface LabArtifactIndex {
    readonly schema: typeof LAB_ARTIFACT_INDEX_SCHEMA;
    /** Sorted by artifact_id so the index file is deterministic. */
    readonly artifacts: readonly LabArtifact[];
}
/** Return the declared contract version, or null when the value has none. */
export declare function artifactSchemaVersion(value: unknown): string | null;
export declare function validateArtifact(raw: unknown): string[];
export declare function validateArtifactIndex(raw: unknown): string[];
