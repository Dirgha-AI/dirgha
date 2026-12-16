/**
 * Immutable fleet registry: validated members with unique member and workcell
 * identities. Mutations return a new registry and never change the input.
 */

import { sha256CanonicalJson } from "../../lab-evidence/src/canonical.js";
import { FleetError } from "./errors.js";
import {
  compareStrings,
  errorMessage,
  isNonEmptyString,
  isRecord,
  isTimestamp,
  snapshot,
  toIsoTimestamp,
  type FleetNow,
} from "./internal.js";
import { validateFleetMember, type FleetMember } from "./member.js";

export const FLEET_REGISTRY_SCHEMA = "dirgha.lab.fleet-registry/1" as const;

export interface FleetRegistry {
  readonly schema: typeof FLEET_REGISTRY_SCHEMA;
  readonly registry_id: string;
  readonly updated_at: string;
  readonly members: readonly FleetMember[];
}

export interface FleetRegistryOptions {
  readonly registry_id?: string;
  readonly updated_at?: string;
}

/** Deterministic default timestamp for generated registries. */
export const DEFAULT_FLEET_REGISTRY_UPDATED_AT = "1970-01-01T00:00:00.000Z" as const;

/** Validate structure, every member, and both fleet-wide uniqueness rules. */
export function validateFleetRegistry(raw: unknown): string[] {
  if (!isRecord(raw)) return ["fleet registry must be an object"];
  const errors: string[] = [];
  if (raw.schema !== FLEET_REGISTRY_SCHEMA) errors.push(`schema must be ${FLEET_REGISTRY_SCHEMA}`);
  if (!isNonEmptyString(raw.registry_id)) errors.push("registry_id must be a non-empty string");
  if (!isTimestamp(raw.updated_at)) errors.push("updated_at must be an ISO timestamp");
  if (!Array.isArray(raw.members)) {
    errors.push("members must be an array");
    return errors;
  }

  const memberIds = new Set<string>();
  const workcellIds = new Set<string>();
  raw.members.forEach((member, index) => {
    errors.push(...validateFleetMember(member).map((error) => `members[${index}]: ${error}`));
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

function sortMembers(members: readonly FleetMember[]): FleetMember[] {
  return [...members].sort((left, right) => {
    const leftId = isRecord(left) && typeof left.member_id === "string" ? left.member_id : "";
    const rightId = isRecord(right) && typeof right.member_id === "string" ? right.member_id : "";
    return compareStrings(leftId, rightId);
  });
}

/**
 * Create a registry only after every member and uniqueness constraint passes.
 * Members are stored sorted by member ID. The registry ID defaults to a hash of
 * the members, and `updated_at` defaults to the epoch for reproducibility.
 */
export function createFleetRegistry(
  members: readonly FleetMember[] = [],
  options: FleetRegistryOptions = {},
): FleetRegistry {
  if (!Array.isArray(members)) throw new FleetError("INVALID_INPUT", "members must be an array");
  const sorted = sortMembers(members);

  let registryId = options.registry_id;
  if (registryId === undefined) {
    try {
      registryId = `fleet-registry-${sha256CanonicalJson(sorted, "fleet members")}`;
    } catch (error) {
      throw new FleetError("INVALID_INPUT", `Fleet members must be canonical JSON: ${errorMessage(error)}`);
    }
  }

  const registry: FleetRegistry = {
    schema: FLEET_REGISTRY_SCHEMA,
    registry_id: registryId,
    updated_at: options.updated_at ?? DEFAULT_FLEET_REGISTRY_UPDATED_AT,
    members: sorted,
  };
  const errors = validateFleetRegistry(registry);
  if (errors.length > 0) {
    throw new FleetError("INVALID_REGISTRY", `Invalid fleet registry: ${errors.join("; ")}`, { errors });
  }
  return { ...registry, members: registry.members.map((member) => snapshot(member)) };
}

/** Add one member and stamp `updated_at` from the injected clock. */
export function addFleetMember(registry: FleetRegistry, member: FleetMember, now: FleetNow): FleetRegistry {
  const registryErrors = validateFleetRegistry(registry);
  if (registryErrors.length > 0) {
    throw new FleetError("INVALID_REGISTRY", `Invalid fleet registry: ${registryErrors.join("; ")}`, { errors: registryErrors });
  }
  const memberErrors = validateFleetMember(member);
  if (memberErrors.length > 0) {
    throw new FleetError("INVALID_MEMBER", `Invalid fleet member: ${memberErrors.join("; ")}`, { errors: memberErrors });
  }
  if (registry.members.some((existing) => existing.member_id === member.member_id)) {
    throw new FleetError("DUPLICATE_MEMBER", `Fleet member ${member.member_id} is already registered`, { member_id: member.member_id });
  }
  if (registry.members.some((existing) => existing.workcell_id === member.workcell_id)) {
    throw new FleetError("DUPLICATE_WORKCELL", `Workcell ${member.workcell_id} is already registered`, { workcell_id: member.workcell_id });
  }

  const updated: FleetRegistry = {
    ...registry,
    updated_at: toIsoTimestamp(now),
    members: sortMembers([...registry.members, snapshot(member)]),
  };
  const errors = validateFleetRegistry(updated);
  if (errors.length > 0) {
    throw new FleetError("INVALID_REGISTRY", `Invalid fleet registry: ${errors.join("; ")}`, { errors });
  }
  return updated;
}

/** Remove one member by ID and stamp `updated_at` from the injected clock. */
export function removeFleetMember(registry: FleetRegistry, member_id: string, now: FleetNow): FleetRegistry {
  const registryErrors = validateFleetRegistry(registry);
  if (registryErrors.length > 0) {
    throw new FleetError("INVALID_REGISTRY", `Invalid fleet registry: ${registryErrors.join("; ")}`, { errors: registryErrors });
  }
  if (!isNonEmptyString(member_id)) throw new FleetError("INVALID_INPUT", "member_id must be a non-empty string", { field: "member_id" });
  if (!registry.members.some((member) => member.member_id === member_id)) {
    throw new FleetError("MEMBER_NOT_FOUND", `Unknown fleet member ${member_id}`, { member_id });
  }
  return {
    ...registry,
    updated_at: toIsoTimestamp(now),
    members: registry.members.filter((member) => member.member_id !== member_id),
  };
}
