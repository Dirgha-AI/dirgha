/**
 * Deterministic rollback planning between two sealed-release manifests.
 *
 * A plan is refused unless the previous release version is strictly
 * semver-lower than the current release and both releases describe exactly the
 * same members and workcells.
 */

import { FleetError } from "./errors.js";
import { compareStrings, isNonEmptyString, isRecord } from "./internal.js";
import { validateFleetReleaseManifest, type FleetReleaseManifest } from "./release.js";
import { compareSemver, isSemver } from "./semver.js";

export const FLEET_ROLLBACK_SCHEMA = "dirgha.lab.fleet-rollback/1" as const;

export interface FleetRollbackMember {
  readonly member_id: string;
  readonly workcell_id: string;
  readonly from_version: string;
  readonly to_version: string;
}

export interface FleetRollbackPlan {
  readonly schema: typeof FLEET_ROLLBACK_SCHEMA;
  readonly release_id: string;
  readonly target_release_id: string;
  readonly from_version: string;
  readonly to_version: string;
  readonly members: readonly FleetRollbackMember[];
}

/** Validate the rollback plan structure, semver fields and member/workcell uniqueness. */
export function validateFleetRollbackPlan(raw: unknown): string[] {
  if (!isRecord(raw)) return ["fleet rollback plan must be an object"];
  const errors: string[] = [];
  if (raw.schema !== FLEET_ROLLBACK_SCHEMA) errors.push(`schema must be ${FLEET_ROLLBACK_SCHEMA}`);
  for (const field of ["release_id", "target_release_id"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  for (const field of ["from_version", "to_version"] as const) {
    if (!isSemver(raw[field])) errors.push(`${field} must be strict semver`);
  }
  if (!Array.isArray(raw.members) || raw.members.length === 0) {
    errors.push("members must be a non-empty array");
    return errors;
  }

  const memberIds = new Set<string>();
  const workcellIds = new Set<string>();
  raw.members.forEach((member, index) => {
    if (!isRecord(member)) {
      errors.push(`members[${index}] must be an object`);
      return;
    }
    for (const field of ["member_id", "workcell_id"] as const) {
      if (!isNonEmptyString(member[field])) errors.push(`members[${index}].${field} must be a non-empty string`);
    }
    for (const field of ["from_version", "to_version"] as const) {
      if (!isSemver(member[field])) errors.push(`members[${index}].${field} must be strict semver`);
    }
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

function requireManifest(release: unknown, label: string): FleetReleaseManifest {
  const errors = validateFleetReleaseManifest(release);
  if (errors.length > 0) {
    throw new FleetError("INVALID_RELEASE", `Invalid ${label}: ${errors.join("; ")}`, { errors });
  }
  return release as FleetReleaseManifest;
}

/**
 * Plan a per-member rollback from `currentRelease` to `previousRelease`.
 * Members are sorted by ID; each member's plan moves from the current
 * release's target version to the previous release's target version.
 */
export function planRollback(currentRelease: FleetReleaseManifest, previousRelease: FleetReleaseManifest): FleetRollbackPlan {
  const current = requireManifest(currentRelease, "currentRelease");
  const previous = requireManifest(previousRelease, "previousRelease");

  if (compareSemver(previous.version, current.version) >= 0) {
    throw new FleetError(
      "ROLLBACK_REFUSED",
      `Previous release ${previous.version} is not semver-lower than current release ${current.version}`,
      { current_version: current.version, previous_version: previous.version },
    );
  }

  const currentMembers = new Map(current.members.map((member) => [member.member_id, member]));
  const previousMembers = new Map(previous.members.map((member) => [member.member_id, member]));
  const errors: string[] = [];
  if (currentMembers.size !== previousMembers.size) errors.push("release members do not match");
  for (const [memberId, member] of currentMembers) {
    const target = previousMembers.get(memberId);
    if (target === undefined) errors.push(`member ${memberId} is not present in the previous release`);
    else if (target.workcell_id !== member.workcell_id) errors.push(`member ${memberId} workcell_id does not match`);
  }
  for (const memberId of previousMembers.keys()) {
    if (!currentMembers.has(memberId)) errors.push(`member ${memberId} is not present in the current release`);
  }
  if (errors.length > 0) {
    throw new FleetError("ROLLBACK_REFUSED", `Cannot roll back: ${errors.join("; ")}`, { errors });
  }

  const members: FleetRollbackMember[] = [...current.members]
    .sort((left, right) => compareStrings(left.member_id, right.member_id))
    .map((member) => ({
      member_id: member.member_id,
      workcell_id: member.workcell_id,
      from_version: member.to_version,
      to_version: previousMembers.get(member.member_id)!.to_version,
    }));

  return {
    schema: FLEET_ROLLBACK_SCHEMA,
    release_id: current.release_id,
    target_release_id: previous.release_id,
    from_version: current.version,
    to_version: previous.version,
    members,
  };
}
