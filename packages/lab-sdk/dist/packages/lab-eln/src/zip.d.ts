/**
 * Minimal deterministic ZIP writer/reader for .eln archives (stored entries,
 * UTF-8 names, fixed DOS timestamp). Uses only node:zlib for reading deflated
 * entries. No external dependency and no clock or randomness in output.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export interface ZipEntryInput {
    readonly name: string;
    readonly data: Uint8Array;
}
export interface ZipEntry {
    readonly name: string;
    readonly data: Uint8Array;
    readonly method: 0 | 8;
    readonly crc32: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
}
export interface ZipReadResult {
    readonly entries: readonly ZipEntry[];
    readonly errors: readonly string[];
}
export declare function crc32(data: Uint8Array): number;
/** Build a deterministic stored-entry ZIP archive. */
export declare function createZip(entries: readonly ZipEntryInput[]): Uint8Array;
/** Read and structurally validate ZIP entries; returns errors instead of throwing. */
export declare function readZipEntries(input: Uint8Array): ZipReadResult;
