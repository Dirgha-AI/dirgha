/**
 * Deterministic rollback planning between two sealed-release manifests.
 *
 * A plan is refused unless the previous release version is strictly
 * semver-lower than the current release and both releases describe exactly the
 * same members and workcells.
 */

import { FleetError } from "./errors.js";
import { compareStrings } from "./internal.js";
import { validateFleetReleaseManifest, type FleetReleaseManifest } from "./release.js";
import { compareSemver } from "./semver.js";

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
