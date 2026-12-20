/**
 * File-backed update channel: a local directory of sealed release envelopes
 * plus a validated `index.json`.
 *
 * This is transport only. It reads local files and never contacts a network,
 * a member or a hardware target. Releases returned here are still untrusted:
 * the fleet update agent verifies the Ed25519 signature and manifest before applying one.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isCanonicalEd25519Signature } from "../../lab-evidence/src/crypto.js";
import { FleetError } from "./errors.js";
import { compareStrings, errorMessage, isNonEmptyString, isRecord, snapshot } from "./internal.js";
import {
  FLEET_RELEASE_SIGNATURE_SCHEME,
  validateFleetReleaseManifest,
  type FleetReleaseManifest,
  type SealedFleetRelease,
} from "./release.js";
import { compareSemver, isSemver } from "./semver.js";

export const FLEET_UPDATE_CHANNEL_SCHEMA = "dirgha.lab.fleet-update-channel/1" as const;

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
 * A release file must be a plain relative path that stays inside the channel
 * directory. Returns an error description, or null when the path is safe.
 */
function channelFileError(file: string, directory: string): string | null {
  if (file.includes("\0")) return "must be a valid path";
  if (isAbsolute(file)) return "must be a relative path inside the channel directory";
  let target: string;
  try {
    target = resolve(directory, file);
  } catch {
    return "must be a valid path";
  }
  const rel = relative(resolve(directory), target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return "must stay inside the channel directory";
  }
  return null;
}

/**
 * Validate the channel index structure: schema, channel ID, every release and
 * unique release IDs. When `directory` is supplied, release file paths are
 * also checked so they cannot escape it.
 */
export function validateFleetUpdateChannelIndex(raw: unknown, directory?: string): string[] {
  if (!isRecord(raw)) return ["fleet update channel index must be an object"];
  const errors: string[] = [];
  if (raw.schema !== FLEET_UPDATE_CHANNEL_SCHEMA) errors.push(`schema must be ${FLEET_UPDATE_CHANNEL_SCHEMA}`);
  if (!isNonEmptyString(raw.channel_id)) errors.push("channel_id must be a non-empty string");
  if (!Array.isArray(raw.releases)) {
    errors.push("releases must be an array");
    return errors;
  }

  const releaseIds = new Set<string>();
  raw.releases.forEach((release, index) => {
    if (!isRecord(release)) {
      errors.push(`releases[${index}] must be an object`);
      return;
    }
    for (const field of ["release_id", "file"] as const) {
      if (!isNonEmptyString(release[field])) errors.push(`releases[${index}].${field} must be a non-empty string`);
    }
    if (!isSemver(release.version)) errors.push(`releases[${index}].version must be strict semver`);
    if (isNonEmptyString(release.release_id)) {
      if (releaseIds.has(release.release_id)) errors.push("release IDs must be unique");
      else releaseIds.add(release.release_id);
    }
    if (directory !== undefined && isNonEmptyString(release.file)) {
      const pathError = channelFileError(release.file, directory);
      if (pathError !== null) errors.push(`releases[${index}].file ${pathError}`);
    }
  });
  return errors;
}

/**
 * Update channel backed by a local directory. The index is read and validated
 * once, at construction; release files are read on demand. Entries are kept in
 * semver-descending order with release ID as the deterministic tie-break.
 */
export class FileUpdateChannel implements UpdateChannel {
  readonly channel_id: string;
  private readonly directory: string;
  private readonly entries: readonly FileUpdateChannelIndexRelease[];

  constructor(options: FileUpdateChannelOptions) {
    if (!isRecord(options) || !isNonEmptyString(options.directory)) {
      throw new FleetError("INVALID_INPUT", "FileUpdateChannel requires a non-empty directory", { field: "directory" });
    }
    this.directory = resolve(options.directory);
    const indexPath = join(this.directory, "index.json");

    let text: string;
    try {
      text = readFileSync(indexPath, "utf8");
    } catch (error) {
      throw new FleetError("UPDATE_CHANNEL_IO", `Failed to read update channel index ${indexPath}: ${errorMessage(error)}`, {
        path: indexPath,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new FleetError(
        "INVALID_UPDATE_CHANNEL",
        `Update channel index ${indexPath} is not valid JSON: ${errorMessage(error)}`,
        { path: indexPath },
      );
    }

    const errors = validateFleetUpdateChannelIndex(parsed, this.directory);
    if (errors.length > 0) {
      throw new FleetError("INVALID_UPDATE_CHANNEL", `Invalid update channel index ${indexPath}: ${errors.join("; ")}`, {
        path: indexPath,
        errors,
      });
    }

    const index = parsed as FileUpdateChannelIndex;
    this.channel_id = index.channel_id;
    this.entries = [...index.releases]
      .map((entry) => snapshot(entry))
      .sort((left, right) => compareSemver(right.version, left.version) || compareStrings(left.release_id, right.release_id));
  }

  /** Read and structurally validate one sealed release, matching it to its index entry. */
  private readRelease(entry: FileUpdateChannelIndexRelease): SealedFleetRelease {
    const path = resolve(this.directory, entry.file);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      throw new FleetError("UPDATE_CHANNEL_IO", `Failed to read release ${entry.release_id} from ${path}: ${errorMessage(error)}`, {
        path,
        release_id: entry.release_id,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new FleetError(
        "INVALID_UPDATE_CHANNEL",
        `Release ${entry.release_id} at ${path} is not valid JSON: ${errorMessage(error)}`,
        { path, release_id: entry.release_id },
      );
    }
    if (!isRecord(parsed)) {
      throw new FleetError("INVALID_UPDATE_CHANNEL", `Release ${entry.release_id} at ${path} must be a sealed release object`, {
        path,
        release_id: entry.release_id,
      });
    }

    const errors: string[] = [];
    if (parsed.scheme !== FLEET_RELEASE_SIGNATURE_SCHEME) errors.push(`scheme must be ${FLEET_RELEASE_SIGNATURE_SCHEME}`);
    if (!isCanonicalEd25519Signature(parsed.signature)) {
      errors.push("signature must be canonical base64 for 64 bytes");
    }
    if (parsed.key_id !== undefined && !isNonEmptyString(parsed.key_id)) {
      errors.push("key_id must be a non-empty string");
    }
    errors.push(...validateFleetReleaseManifest(parsed.manifest).map((error) => `manifest: ${error}`));
    if (errors.length === 0) {
      const manifest = parsed.manifest as FleetReleaseManifest;
      if (manifest.release_id !== entry.release_id) {
        errors.push(`manifest release_id ${manifest.release_id} does not match index ${entry.release_id}`);
      }
      if (manifest.version !== entry.version) {
        errors.push(`manifest version ${manifest.version} does not match index ${entry.version}`);
      }
    }
    if (errors.length > 0) {
      throw new FleetError("INVALID_UPDATE_CHANNEL", `Invalid release ${entry.release_id} at ${path}: ${errors.join("; ")}`, {
        path,
        release_id: entry.release_id,
        errors,
      });
    }

    return {
      manifest: snapshot(parsed.manifest as FleetReleaseManifest),
      scheme: FLEET_RELEASE_SIGNATURE_SCHEME,
      ...(parsed.key_id === undefined ? {} : { key_id: parsed.key_id as string }),
      signature: parsed.signature as string,
    };
  }

  /** Every indexed release in semver-descending order, dated by its manifest. */
  async list(): Promise<ReleaseEntry[]> {
    return this.entries.map((entry) => {
      const sealed = this.readRelease(entry);
      return { release_id: entry.release_id, version: entry.version, published_at: sealed.manifest.created_at };
    });
  }

  /** Fetch one indexed release by ID. Unknown IDs and unreadable files are refused. */
  async fetch(release_id: string): Promise<SealedFleetRelease> {
    if (!isNonEmptyString(release_id)) {
      throw new FleetError("INVALID_INPUT", "release_id must be a non-empty string", { field: "release_id" });
    }
    const entry = this.entries.find((candidate) => candidate.release_id === release_id);
    if (entry === undefined) {
      throw new FleetError("INVALID_UPDATE_CHANNEL", `Release ${release_id} is not published in channel ${this.channel_id}`, {
        release_id,
        channel_id: this.channel_id,
      });
    }
    return this.readRelease(entry);
  }
}
