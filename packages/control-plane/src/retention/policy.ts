/**
 * Per-workspace TTL retention policy and legal hold.
 *
 * A workspace that never sets a policy is shown the conservative defaults
 * below by `GET /retention` and uses them for an explicit purge, but the
 * scheduler only purges workspaces with a stored policy — nothing is deleted
 * automatically until an admin saves one. The purge engine only deletes rows
 * older than the policy cutoff, and a legal hold blocks every purge for that
 * workspace until an admin lifts it. `0` days means "keep forever" for that
 * table — it is never read as "delete now".
 */

import type { Repository } from "../db/repository.ts";
import type { WorkspaceRetentionPolicyRow } from "../types.ts";

export const RETENTION_POLICY_DAY_MS = 86_400_000;
export const MAX_WORKSPACE_RETENTION_DAYS = 3_650;

export interface WorkspaceRetentionPolicyInput {
  traceRetentionDays?: number;
  evidenceRetentionDays?: number;
  runRetentionDays?: number;
  scanRetentionDays?: number;
  desktopRetentionDays?: number;
  backupRetentionDays?: number;
}

export interface WorkspaceRetentionPolicy extends Required<WorkspaceRetentionPolicyInput> {
  workspaceId: string;
  legalHold: boolean;
  legalHoldReason: string | null;
  legalHoldSetBy: string | null;
  legalHoldSetAt: string | null;
  updatedBy: string;
  updatedAt: string;
}

export const DEFAULT_WORKSPACE_RETENTION: Required<WorkspaceRetentionPolicyInput> = {
  traceRetentionDays: 365,
  evidenceRetentionDays: 365,
  runRetentionDays: 180,
  scanRetentionDays: 180,
  desktopRetentionDays: 180,
  backupRetentionDays: 35,
};

export class RetentionPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetentionPolicyError";
  }
}

const DAY_FIELDS: Array<{ key: keyof WorkspaceRetentionPolicyInput; label: string; min: number }> = [
  { key: "traceRetentionDays", label: "traceRetentionDays", min: 0 },
  { key: "evidenceRetentionDays", label: "evidenceRetentionDays", min: 0 },
  { key: "runRetentionDays", label: "runRetentionDays", min: 0 },
  { key: "scanRetentionDays", label: "scanRetentionDays", min: 0 },
  { key: "desktopRetentionDays", label: "desktopRetentionDays", min: 0 },
  { key: "backupRetentionDays", label: "backupRetentionDays", min: 1 },
];

/** Validate a partial policy update. Throws `RetentionPolicyError` on any bad value. */
export function validateRetentionPolicyInput(input: unknown): WorkspaceRetentionPolicyInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new RetentionPolicyError("Retention policy must be a JSON object");
  }
  const record = input as Record<string, unknown>;
  const known = new Set<string>(DAY_FIELDS.map((field) => field.key));
  for (const key of Object.keys(record)) {
    if (!known.has(key)) {
      throw new RetentionPolicyError(`Unknown retention policy field "${key}"`);
    }
  }
  const out: WorkspaceRetentionPolicyInput = {};
  for (const field of DAY_FIELDS) {
    const value = record[field.key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new RetentionPolicyError(`Field "${field.label}" must be an integer number of days`);
    }
    if (value < field.min || value > MAX_WORKSPACE_RETENTION_DAYS) {
      throw new RetentionPolicyError(
        `Field "${field.label}" must be between ${field.min} and ${MAX_WORKSPACE_RETENTION_DAYS}`,
      );
    }
    out[field.key] = value;
  }
  if (Object.keys(out).length === 0) {
    throw new RetentionPolicyError("Retention policy must set at least one field");
  }
  return out;
}

function fromRow(row: WorkspaceRetentionPolicyRow): WorkspaceRetentionPolicy {
  return {
    workspaceId: row.workspaceId,
    traceRetentionDays: row.traceRetentionDays,
    evidenceRetentionDays: row.evidenceRetentionDays,
    runRetentionDays: row.runRetentionDays,
    scanRetentionDays: row.scanRetentionDays,
    desktopRetentionDays: row.desktopRetentionDays,
    backupRetentionDays: row.backupRetentionDays,
    legalHold: row.legalHold,
    legalHoldReason: row.legalHoldReason,
    legalHoldSetBy: row.legalHoldSetBy,
    legalHoldSetAt: row.legalHoldSetAt,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  };
}

/** The stored policy, or the documented defaults when the workspace has none. */
export function resolveWorkspaceRetentionPolicy(repo: Repository, workspaceId: string): WorkspaceRetentionPolicy {
  const row = repo.workspaceRetentionPolicy(workspaceId);
  if (row) return fromRow(row);
  return {
    workspaceId,
    ...DEFAULT_WORKSPACE_RETENTION,
    legalHold: false,
    legalHoldReason: null,
    legalHoldSetBy: null,
    legalHoldSetAt: null,
    updatedBy: "default",
    updatedAt: "",
  };
}

export function setWorkspaceRetentionPolicy(
  repo: Repository,
  workspaceId: string,
  input: unknown,
  actor: string,
  now: Date,
): WorkspaceRetentionPolicy {
  const update = validateRetentionPolicyInput(input);
  const current = resolveWorkspaceRetentionPolicy(repo, workspaceId);
  const nowIso = now.toISOString();
  const saved = repo.upsertWorkspaceRetentionPolicy({
    workspaceId,
    traceRetentionDays: update.traceRetentionDays ?? current.traceRetentionDays,
    evidenceRetentionDays: update.evidenceRetentionDays ?? current.evidenceRetentionDays,
    runRetentionDays: update.runRetentionDays ?? current.runRetentionDays,
    scanRetentionDays: update.scanRetentionDays ?? current.scanRetentionDays,
    desktopRetentionDays: update.desktopRetentionDays ?? current.desktopRetentionDays,
    backupRetentionDays: update.backupRetentionDays ?? current.backupRetentionDays,
    legalHold: current.legalHold,
    legalHoldReason: current.legalHoldReason,
    legalHoldSetBy: current.legalHoldSetBy,
    legalHoldSetAt: current.legalHoldSetAt,
    updatedBy: actor,
    updatedAt: nowIso,
  });
  return fromRow(saved);
}

export function setWorkspaceLegalHold(
  repo: Repository,
  workspaceId: string,
  input: { active: boolean; reason?: string | null },
  actor: string,
  now: Date,
): WorkspaceRetentionPolicy {
  if (typeof input.active !== "boolean") throw new RetentionPolicyError('Field "active" must be a boolean');
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (input.active && reason.length === 0) {
    throw new RetentionPolicyError('Field "reason" is required when placing a workspace on legal hold');
  }
  if (reason.length > 500) throw new RetentionPolicyError('Field "reason" exceeds 500 characters');
  const current = resolveWorkspaceRetentionPolicy(repo, workspaceId);
  const nowIso = now.toISOString();
  const saved = repo.upsertWorkspaceRetentionPolicy({
    workspaceId,
    traceRetentionDays: current.traceRetentionDays,
    evidenceRetentionDays: current.evidenceRetentionDays,
    runRetentionDays: current.runRetentionDays,
    scanRetentionDays: current.scanRetentionDays,
    desktopRetentionDays: current.desktopRetentionDays,
    backupRetentionDays: current.backupRetentionDays,
    legalHold: input.active,
    legalHoldReason: input.active ? reason : null,
    legalHoldSetBy: actor,
    legalHoldSetAt: nowIso,
    updatedBy: actor,
    updatedAt: nowIso,
  });
  return fromRow(saved);
}
