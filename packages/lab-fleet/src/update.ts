/**
 * Local OTA bookkeeping: apply a sealed release, or a rollback plan, to the
 * fleet update state and return an auditable report.
 *
 * Applying here means updating the local state record only. No artifact is
 * downloaded, no member is contacted and no hardware is flashed; real
 * deployment remains human-gated. Every operation is fail-closed: if any
 * member is refused, the whole state is returned unchanged.
 */

import { FleetError } from "./errors.js";
import { compareStrings, isTimestamp, snapshot, toIsoTimestamp } from "./internal.js";
import type { LabTrustStore } from "../../lab-evidence/src/trust-store.js";
import {
  validateFleetReleaseManifest,
  verifyFleetRelease,
  type FleetEd25519Key,
  type FleetHmacKey,
  type SealedFleetRelease,
} from "./release.js";
import { validateFleetRollbackPlan, type FleetRollbackPlan } from "./rollback.js";
import { compareSemver } from "./semver.js";
import {
  validateFleetUpdateState,
  type FleetUpdateState,
  type FleetUpdateStateMember,
} from "./state.js";

export const FLEET_UPDATE_REPORT_SCHEMA = "dirgha.lab.fleet-update-report/1" as const;

export type FleetUpdateAction = "apply" | "rollback";

export interface FleetUpdateApplied {
  readonly member_id: string;
  readonly from_version: string;
  readonly to_version: string;
}

export interface FleetUpdateRefused {
  readonly member_id: string;
  readonly reason: string;
}

export interface FleetUpdateReport {
  readonly schema: typeof FLEET_UPDATE_REPORT_SCHEMA;
  readonly ok: boolean;
  readonly release_id: string;
  readonly action: FleetUpdateAction;
  readonly applied: readonly FleetUpdateApplied[];
  readonly refused: readonly FleetUpdateRefused[];
}

export interface FleetUpdateResult {
  readonly state: FleetUpdateState;
  readonly report: FleetUpdateReport;
}

export interface FleetApplyReleaseOptions {
  readonly publicKey?: FleetEd25519Key;
  readonly trustStore?: LabTrustStore;
  readonly keyId?: string;
  readonly now?: Date | string;
  readonly allowLegacyHmac?: boolean;
  readonly hmacKey?: FleetHmacKey;
  readonly state: FleetUpdateState;
  readonly appliedAt: string;
}

export interface FleetRollbackReleaseOptions {
  readonly state: FleetUpdateState;
  readonly appliedAt: string;
}

function requireState(state: unknown): FleetUpdateState {
  const errors = validateFleetUpdateState(state);
  if (errors.length > 0) {
    throw new FleetError("INVALID_UPDATE_STATE", `Invalid fleet update state: ${errors.join("; ")}`, { errors });
  }
  return snapshot(state as FleetUpdateState);
}

function requireAppliedAt(appliedAt: unknown): string {
  if (!isTimestamp(appliedAt)) {
    throw new FleetError("INVALID_INPUT", "appliedAt must be an ISO timestamp", { field: "appliedAt" });
  }
  return toIsoTimestamp(appliedAt, "appliedAt");
}

function report(
  action: FleetUpdateAction,
  releaseId: string,
  applied: readonly FleetUpdateApplied[],
  refused: readonly FleetUpdateRefused[],
): FleetUpdateReport {
  return {
    schema: FLEET_UPDATE_REPORT_SCHEMA,
    ok: refused.length === 0,
    release_id: releaseId,
    action,
    applied: [...applied].sort((left, right) => compareStrings(left.member_id, right.member_id)),
    refused: [...refused].sort((left, right) => compareStrings(left.member_id, right.member_id)),
  };
}

/** Build the next state, refusing to return anything that would not validate. */
function withMembers(
  state: FleetUpdateState,
  members: readonly FleetUpdateStateMember[],
  updatedAt: string,
): FleetUpdateState {
  const updated: FleetUpdateState = {
    ...state,
    updated_at: updatedAt,
    members: [...members].sort((left, right) => compareStrings(left.member_id, right.member_id)),
  };
  const errors = validateFleetUpdateState(updated);
  if (errors.length > 0) {
    throw new FleetError("INVALID_UPDATE_STATE", `Update would produce an invalid fleet update state: ${errors.join("; ")}`, {
      errors,
    });
  }
  return updated;
}

/**
 * Verify and apply a sealed release to the update state.
 *
 * The signature is verified before the manifest is trusted (a bad seal throws
 * `INVALID_RELEASE`). Per member, an existing state entry must have the same
 * workcell and must not be downgraded (semver). Any refusal fails the whole
 * update closed: the returned state equals the input state.
 */
export function applyFleetRelease(sealed: SealedFleetRelease, options: FleetApplyReleaseOptions): FleetUpdateResult {
  const state = requireState(options?.state);
  const appliedAt = requireAppliedAt(options?.appliedAt);

  const verification = verifyFleetRelease(sealed, {
    ...(options?.publicKey === undefined ? {} : { publicKey: options.publicKey }),
    ...(options?.trustStore === undefined ? {} : { trustStore: options.trustStore }),
    ...(options?.keyId === undefined ? {} : { keyId: options.keyId }),
    ...(options?.now === undefined ? {} : { now: options.now }),
    ...(options?.allowLegacyHmac === undefined ? {} : { allowLegacyHmac: options.allowLegacyHmac }),
    ...(options?.hmacKey === undefined ? {} : { hmacKey: options.hmacKey }),
  });
  if (!verification.ok) {
    throw new FleetError("INVALID_RELEASE", `Sealed fleet release failed verification: ${verification.errors.join("; ")}`, {
      errors: verification.errors,
    });
  }
  const manifest = (sealed as SealedFleetRelease).manifest;
  const manifestErrors = validateFleetReleaseManifest(manifest);
  if (manifestErrors.length > 0) {
    throw new FleetError("INVALID_RELEASE", `Invalid fleet release manifest: ${manifestErrors.join("; ")}`, {
      errors: manifestErrors,
    });
  }

  const current = new Map(state.members.map((member) => [member.member_id, member]));
  const workcellOwner = new Map(state.members.map((member) => [member.workcell_id, member.member_id]));
  const next = new Map(current);
  const applied: FleetUpdateApplied[] = [];
  const refused: FleetUpdateRefused[] = [];

  for (const releaseMember of [...manifest.members].sort((left, right) => compareStrings(left.member_id, right.member_id))) {
    const memberId = releaseMember.member_id;
    const existing = current.get(memberId);
    if (existing !== undefined) {
      if (existing.workcell_id !== releaseMember.workcell_id) {
        refused.push({
          member_id: memberId,
          reason: `workcell mismatch: state has ${existing.workcell_id}, release expects ${releaseMember.workcell_id}`,
        });
        continue;
      }
      if (compareSemver(releaseMember.to_version, existing.version) < 0) {
        refused.push({
          member_id: memberId,
          reason: `downgrade refused: ${existing.version} -> ${releaseMember.to_version}`,
        });
        continue;
      }
      applied.push({ member_id: memberId, from_version: existing.version, to_version: releaseMember.to_version });
      next.set(memberId, {
        ...existing,
        version: releaseMember.to_version,
        release_id: manifest.release_id,
        applied_at: appliedAt,
      });
      continue;
    }

    const owner = workcellOwner.get(releaseMember.workcell_id);
    if (owner !== undefined) {
      refused.push({
        member_id: memberId,
        reason: `workcell ${releaseMember.workcell_id} is already assigned to member ${owner}`,
      });
      continue;
    }
    applied.push({
      member_id: memberId,
      from_version: releaseMember.from_version,
      to_version: releaseMember.to_version,
    });
    next.set(memberId, {
      member_id: memberId,
      workcell_id: releaseMember.workcell_id,
      version: releaseMember.to_version,
      release_id: manifest.release_id,
      applied_at: appliedAt,
    });
  }

  if (refused.length > 0) {
    return { state: snapshot(state), report: report("apply", manifest.release_id, [], refused) };
  }
  return {
    state: withMembers(state, [...next.values()], appliedAt),
    report: report("apply", manifest.release_id, applied, []),
  };
}

/**
 * Apply a rollback plan to the update state.
 *
 * The plan must validate, and every member's current state version and
 * workcell must equal what the plan expects, and the target must be semver-
 * lower than the expected version. Any refusal returns the state unchanged.
 */
export function rollbackFleetRelease(plan: FleetRollbackPlan, options: FleetRollbackReleaseOptions): FleetUpdateResult {
  const state = requireState(options?.state);
  const appliedAt = requireAppliedAt(options?.appliedAt);

  const planErrors = validateFleetRollbackPlan(plan);
  if (planErrors.length > 0) {
    throw new FleetError("INVALID_ROLLBACK_PLAN", `Invalid fleet rollback plan: ${planErrors.join("; ")}`, {
      errors: planErrors,
    });
  }

  const current = new Map(state.members.map((member) => [member.member_id, member]));
  const next = new Map(current);
  const applied: FleetUpdateApplied[] = [];
  const refused: FleetUpdateRefused[] = [];

  for (const planMember of [...plan.members].sort((left, right) => compareStrings(left.member_id, right.member_id))) {
    const memberId = planMember.member_id;
    const existing = current.get(memberId);
    if (existing === undefined) {
      refused.push({ member_id: memberId, reason: "member not found in update state" });
      continue;
    }
    if (existing.workcell_id !== planMember.workcell_id) {
      refused.push({
        member_id: memberId,
        reason: `workcell mismatch: state has ${existing.workcell_id}, plan expects ${planMember.workcell_id}`,
      });
      continue;
    }
    if (existing.version !== planMember.from_version) {
      refused.push({
        member_id: memberId,
        reason: `version mismatch: plan expects ${planMember.from_version}, state has ${existing.version}`,
      });
      continue;
    }
    if (compareSemver(planMember.to_version, planMember.from_version) >= 0) {
      refused.push({
        member_id: memberId,
        reason: `target version ${planMember.to_version} is not semver-lower than ${planMember.from_version}`,
      });
      continue;
    }
    applied.push({ member_id: memberId, from_version: existing.version, to_version: planMember.to_version });
    next.set(memberId, {
      ...existing,
      version: planMember.to_version,
      release_id: plan.target_release_id,
      applied_at: appliedAt,
    });
  }

  if (refused.length > 0) {
    return { state: snapshot(state), report: report("rollback", plan.target_release_id, [], refused) };
  }
  return {
    state: withMembers(state, [...next.values()], appliedAt),
    report: report("rollback", plan.target_release_id, applied, []),
  };
}
