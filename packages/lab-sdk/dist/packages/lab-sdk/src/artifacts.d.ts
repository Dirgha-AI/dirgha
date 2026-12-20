/**
 * Local, content-addressed artifact store for the Dirgha Lab SDK.
 *
 * Layout under `<root>`:
 *   index.json          deterministic LabArtifactIndex, sorted by artifact_id
 *   objects/<sha256>    raw artifact bytes
 *
 * The store never opens a network connection. Every read re-hashes the bytes
 * and fails closed on a mismatch; `verify()` audits the whole index.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type LabArtifact, type LabArtifactIndex } from "../../lab-contracts/src/index.js";
export interface ArtifactPutInput {
    readonly kind: string;
    readonly media_type: string;
    readonly data: string | Uint8Array;
    readonly producer?: string;
    /** ISO timestamp; defaults to the current clock. Pass a fixed value for reproducible stores. */
    readonly created_at?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface ArtifactVerification {
    readonly ok: boolean;
    readonly checked: number;
    readonly schema_version: string;
    readonly errors: readonly string[];
}
export interface StoredArtifact {
    readonly artifact: LabArtifact;
    readonly data: Buffer;
}
export declare class LocalArtifactStore {
    readonly root: string;
    private readonly indexFile;
    private readonly objectsDir;
    constructor(root: string);
    private objectPath;
    index(): Promise<LabArtifactIndex>;
    private writeIndex;
    /** Store bytes once. Identical content is idempotent and returns the existing record. */
    put(input: ArtifactPutInput): Promise<LabArtifact>;
    has(artifactId: string): Promise<boolean>;
    list(): Promise<readonly LabArtifact[]>;
    /** Read one artifact, re-hashing the stored bytes before returning them. */
    get(artifactId: string): Promise<StoredArtifact>;
    /** Audit every indexed artifact against the bytes on disk. */
    verify(): Promise<ArtifactVerification>;
}
