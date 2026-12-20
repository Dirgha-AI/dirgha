/**
 * File-backed update channel: a local directory of sealed release envelopes
 * plus a validated `index.json`.
 *
 * This is transport only. It reads local files and never contacts a network,
 * a member or a hardware target. Releases returned here are still untrusted:
 * the fleet update agent verifies the Ed25519 signature and manifest before applying one.
 */
import { type SealedFleetRelease } from "./release.js";
export declare const FLEET_UPDATE_CHANNEL_SCHEMA: "dirgha.lab.fleet-update-channel/1";
/** One published release as a channel advertises it. */
export interface ReleaseEntry {
    readonly release_id: string;
    readonly version: string;
    readonly published_at: string;
}
/**
 * Transport abstraction used by the fleet update agent. Implementations only
 * deliver sealed releases; verification and application are the agent's job.
 */
export interface UpdateChannel {
    readonly channel_id: string;
    list(): Promise<ReleaseEntry[]>;
    fetch(release_id: string): Promise<SealedFleetRelease>;
}
export interface FileUpdateChannelIndexRelease {
    readonly release_id: string;
    readonly version: string;
    readonly file: string;
}
export interface FileUpdateChannelIndex {
    readonly schema: typeof FLEET_UPDATE_CHANNEL_SCHEMA;
    readonly channel_id: string;
    readonly releases: readonly FileUpdateChannelIndexRelease[];
}
export interface FileUpdateChannelOptions {
    readonly directory: string;
}
/**
 * Validate the channel index structure: schema, channel ID, every release and
 * unique release IDs. When `directory` is supplied, release file paths are
 * also checked so they cannot escape it.
 */
export declare function validateFleetUpdateChannelIndex(raw: unknown, directory?: string): string[];
/**
 * Update channel backed by a local directory. The index is read and validated
 * once, at construction; release files are read on demand. Entries are kept in
 * semver-descending order with release ID as the deterministic tie-break.
 */
export declare class FileUpdateChannel implements UpdateChannel {
    readonly channel_id: string;
    private readonly directory;
    private readonly entries;
    constructor(options: FileUpdateChannelOptions);
    /** Read and structurally validate one sealed release, matching it to its index entry. */
    private readRelease;
    /** Every indexed release in semver-descending order, dated by its manifest. */
    list(): Promise<ReleaseEntry[]>;
    /** Fetch one indexed release by ID. Unknown IDs and unreadable files are refused. */
    fetch(release_id: string): Promise<SealedFleetRelease>;
}
