/**
 * Durable fleet update state: which version each member runs, persisted as
 * plain JSON.
 *
 * Saves are atomic: the JSON is written to a temp file in the target
 * directory, fsynced, and only then renamed over the target. A crash or a
 * failed write can never leave a half-written state file, and a load always
 * validates before returning. Nothing here contacts a member or a network.
 */

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sha256CanonicalJson } from "../../lab-evidence/src/canonical.js";
import { FleetError } from "./errors.js";
import { compareStrings, errorMessage, isNonEmptyString, isRecord, isTimestamp, snapshot } from "./internal.js";
import { isSemver } from "./semver.js";

export const FLEET_UPDATE_STATE_SCHEMA = "dirgha.lab.fleet-update-state/1" as const;

export interface FleetUpdateStateMember {
  readonly member_id: string;
  readonly workcell_id: string;
  readonly version: string;
  readonly release_id: string;
  readonly applied_at: string;
}

export interface FleetUpdateState {
  readonly schema: typeof FLEET_UPDATE_STATE_SCHEMA;
  readonly state_id: string;
  readonly updated_at: string;
  readonly members: readonly FleetUpdateStateMember[];
}

export interface FleetUpdateStateOptions {
  readonly state_id?: string;
  readonly updated_at?: string;
}

/** Deterministic default timestamp for generated update states. */
export const DEFAULT_FLEET_UPDATE_STATE_UPDATED_AT = "1970-01-01T00:00:00.000Z" as const;

function validateMember(raw: unknown, index: number): string[] {
  if (!isRecord(raw)) return [`members[${index}] must be an object`];
  const errors: string[] = [];
  for (const field of ["member_id", "workcell_id", "release_id"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`members[${index}].${field} must be a non-empty string`);
  }
  if (!isSemver(raw.version)) errors.push(`members[${index}].version must be strict semver`);
  if (!isTimestamp(raw.applied_at)) errors.push(`members[${index}].applied_at must be an ISO timestamp`);
  return errors;
}

/** Validate structure, every member, and member/workcell uniqueness. */
export function validateFleetUpdateState(raw: unknown): string[] {
  if (!isRecord(raw)) return ["fleet update state must be an object"];
  const errors: string[] = [];
  if (raw.schema !== FLEET_UPDATE_STATE_SCHEMA) errors.push(`schema must be ${FLEET_UPDATE_STATE_SCHEMA}`);
  if (!isNonEmptyString(raw.state_id)) errors.push("state_id must be a non-empty string");
  if (!isTimestamp(raw.updated_at)) errors.push("updated_at must be an ISO timestamp");
  if (!Array.isArray(raw.members)) {
    errors.push("members must be an array");
    return errors;
  }

  const memberIds = new Set<string>();
  const workcellIds = new Set<string>();
  raw.members.forEach((member, index) => {
    errors.push(...validateMember(member, index));
    if (!isRecord(member)) return;
    if (isNonEmptyString(member.member_id)) {
      if (memberIds.has(member.member_id)) errors.push("member IDs must be unique");
      else memberIds.add(member.member_id);
    }
    if (isNonEmptyString(member.workcell_id)) {
      if (workcellIds.has(member.workcell_id)) errors.push("workcell IDs must be unique");
      else workcellIds.add(member.workcell_id);
    }
  });
  return errors;
}

function sortMembers(members: readonly FleetUpdateStateMember[]): FleetUpdateStateMember[] {
  return [...members].sort((left, right) => {
    const leftId = isRecord(left) && typeof left.member_id === "string" ? left.member_id : "";
    const rightId = isRecord(right) && typeof right.member_id === "string" ? right.member_id : "";
    return compareStrings(leftId, rightId);
  });
}

/**
 * Create an update state only after every member and uniqueness constraint
 * passes. Members are stored sorted by member ID. The state ID defaults to a
 * hash of the members, and `updated_at` defaults to the epoch so the same
 * input always produces the same state.
 */
export function createFleetUpdateState(
  members: readonly FleetUpdateStateMember[] = [],
  options: FleetUpdateStateOptions = {},
): FleetUpdateState {
  if (!Array.isArray(members)) throw new FleetError("INVALID_INPUT", "members must be an array");
  const sorted = sortMembers(members);

  let stateId = options.state_id;
  if (stateId === undefined) {
    try {
      stateId = `fleet-update-${sha256CanonicalJson(sorted, "fleet update members")}`;
    } catch (error) {
      throw new FleetError(
        "INVALID_UPDATE_STATE",
        `Fleet update members must be canonical JSON: ${errorMessage(error)}`,
      );
    }
  }

  const state: FleetUpdateState = {
    schema: FLEET_UPDATE_STATE_SCHEMA,
    state_id: stateId,
    updated_at: options.updated_at ?? DEFAULT_FLEET_UPDATE_STATE_UPDATED_AT,
    members: sorted,
  };
  const errors = validateFleetUpdateState(state);
  if (errors.length > 0) {
    throw new FleetError("INVALID_UPDATE_STATE", `Invalid fleet update state: ${errors.join("; ")}`, { errors });
  }
  return { ...state, members: state.members.map((member) => snapshot(member)) };
}

let tempCounter = 0;

function serialize(state: FleetUpdateState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

/**
 * Atomically persist an update state: validate, write a temp file beside the
 * target, fsync it, then rename over the target. On any failure the temp file
 * is removed and the previous target file is untouched.
 */
export function saveFleetUpdateState(path: string, state: FleetUpdateState): void {
  if (!isNonEmptyString(path)) throw new FleetError("INVALID_INPUT", "path must be a non-empty string", { field: "path" });
  const errors = validateFleetUpdateState(state);
  if (errors.length > 0) {
    throw new FleetError("INVALID_UPDATE_STATE", `Invalid fleet update state: ${errors.join("; ")}`, { errors });
  }

  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${tempCounter++}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "w");
    writeSync(fd, serialize(state), null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The original failure is the one worth reporting.
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // The temp file may never have been created.
    }
    throw new FleetError("UPDATE_STATE_IO", `Failed to save fleet update state to ${path}: ${errorMessage(error)}`, { path });
  }
}

/** Read and validate an update state. Corrupt JSON or an invalid state is refused, never returned. */
export function loadFleetUpdateState(path: string): FleetUpdateState {
  if (!isNonEmptyString(path)) throw new FleetError("INVALID_INPUT", "path must be a non-empty string", { field: "path" });
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new FleetError("UPDATE_STATE_IO", `Failed to read fleet update state from ${path}: ${errorMessage(error)}`, { path });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new FleetError("INVALID_UPDATE_STATE", `Fleet update state at ${path} is not valid JSON: ${errorMessage(error)}`, { path });
  }

  const errors = validateFleetUpdateState(parsed);
  if (errors.length > 0) {
    throw new FleetError("INVALID_UPDATE_STATE", `Invalid fleet update state at ${path}: ${errors.join("; ")}`, {
      path,
      errors,
    });
  }
  return snapshot(parsed as FleetUpdateState);
}

/**
 * Disaster recovery: validate a backup state completely, then atomically
 * replace the target. A corrupt or invalid backup is refused before the target
 * is opened, so the target file is left exactly as it was.
 */
export function restoreFleetUpdateState(backupPath: string, targetPath: string): FleetUpdateState {
  const restored = loadFleetUpdateState(backupPath);
  saveFleetUpdateState(targetPath, restored);
  return restored;
}
