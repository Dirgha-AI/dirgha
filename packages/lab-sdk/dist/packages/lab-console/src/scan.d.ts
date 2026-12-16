/**
 * Bounded, read-only directory scan for Lab JSON artifacts.
 *
 * The scan never follows symlinks, never leaves the root, and skips vendored
 * or generated trees. Files are parsed only after a stat size check, so a
 * multi-gigabyte JSON file cannot be pulled into memory by the console.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type ArtifactCategory } from "./schema.js";
export declare const DEFAULT_MAX_DEPTH = 8;
export declare const DEFAULT_MAX_FILE_BYTES: number;
/** Directory names pruned at any depth. */
export declare const SKIPPED_DIRECTORIES: readonly string[];
export interface ScanLimits {
    /** Maximum directory nesting for files (root files are depth 0). Default 8. */
    readonly maxDepth?: number;
    /** Maximum size of a JSON file to parse, in bytes. Default 2 MiB. */
    readonly maxFileBytes?: number;
}
export interface ResolvedScanLimits {
    readonly maxDepth: number;
    readonly maxFileBytes: number;
}
export interface ScannedArtifact {
    /** POSIX-style path relative to the scanned root. */
    readonly path: string;
    readonly schema: string;
    readonly category: ArtifactCategory;
    /** File size in bytes. */
    readonly size: number;
}
export interface ArtifactCounts {
    readonly total: number;
    /** Only categories with at least one artifact, keyed in sorted order. */
    readonly byCategory: Readonly<Record<string, number>>;
}
export interface ArtifactInventory {
    readonly root: string;
    readonly counts: ArtifactCounts;
    readonly artifacts: readonly ScannedArtifact[];
}
/** Validate and fill in scan limits. Throws RangeError for invalid values. */
export declare function resolveScanLimits(limits?: ScanLimits): ResolvedScanLimits;
/** Scan a root directory and return recognized artifacts sorted by path. */
export declare function scanArtifacts(root: string, limits?: ScanLimits): ScannedArtifact[];
/** Scan a root and build the inventory payload served by /api/artifacts. */
export declare function buildInventory(root: string, limits?: ScanLimits): ArtifactInventory;
