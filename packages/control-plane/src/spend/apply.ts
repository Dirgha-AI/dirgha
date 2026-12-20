/**
 * Applies approved avatar/team budget raises exactly once.
 *
 * Raises only ever open a pending approval; this module is the single place
 * where an approved one mutates the target row and raises the matching shared
 * Spend ledger envelope. Every apply appends a signed ledger audit event and a
 * durable control-plane `spend.budget_raised` event carrying the audit/receipt
 * references. Replays fail closed with `already_applied`.
 */

import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { isRecord } from "../http/context.ts";
import { newId } from "../lib/crypto.ts";
import type { ApprovalRow } from "../types.ts";
import { avatarById } from "../avatars/store.ts";
import { getTeam, updateTeam } from "../avatars/team-store.ts";
import { SPEND_BUDGET_MAX_CENTS, raiseScopeEnvelope, scopeForAvatar, scopeForTeam } from "./service.ts";

export const AVATAR_BUDGET_APPROVAL_TOOL = "avatar.budget";
export const AVATAR_BUDGET_APPROVAL_RULE_ID = "avatar.budget.raise_budget";
export const TEAM_BUDGET_APPROVAL_TOOL = "avatar.team";
export const TEAM_BUDGET_APPROVAL_RULE_ID = "avatar.team.raise_budget";

export interface BudgetApplyResult {
  applied: boolean;
  tool?: string;
  action?: string;
  targetAvatarId?: string;
  targetTeamId?: string;
  approvalId?: string;
  budgetCents?: number;
  spendEnvelopeId?: string;
  spendAuditId?: string;
  spendAuditHash?: string;
  policyVersionHash?: string;
  error?: string;
}

function parseInput(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

function budgetRaiseAlreadyApplied(repo: Repository, workspaceId: string, approvalId: string): boolean {
  const rows = repo.db
    .prepare("SELECT payload_json FROM events WHERE workspace_id = ? AND type = 'spend.budget_raised'")
    .all(workspaceId) as Array<{ payload_json: unknown }>;
  for (const row of rows) {
    const payload = parseInput(String(row.payload_json ?? ""));
    if (isRecord(payload) && payload.approvalId === approvalId) return true;
  }
  return false;
}

function errorForReason(reasonCode: string | undefined): string {
  if (reasonCode === "APPROVAL_ALREADY_APPLIED") return "already_applied";
  if (reasonCode === "CAP_BELOW_USED") return "cap_below_used";
  if (reasonCode === "ENVELOPE_NOT_FOUND") return "target_not_found";
  return (reasonCode ?? "spend_raise_failed").toLowerCase();
}

export function applyApprovedBudgetAction(
  repo: Repository,
  config: AppConfig,
  approval: ApprovalRow,
  nowIso: string,
): BudgetApplyResult {
  if (approval.tool !== AVATAR_BUDGET_APPROVAL_TOOL && approval.tool !== TEAM_BUDGET_APPROVAL_TOOL) {
    return { applied: false, error: "not_budget_action" };
  }
  if (approval.status !== "approved") {
    return { applied: false, error: "not_approved" };
  }
  if (approval.action !== "raise_budget") {
    return { applied: false, tool: approval.tool, action: approval.action, error: "unknown_action" };
  }
  const input = parseInput(approval.inputJson);
  if (!isRecord(input)) {
    return { applied: false, tool: approval.tool, action: "raise_budget", error: "invalid_input" };
  }
  const additionalCents = input.additionalCents;
  if (
    typeof additionalCents !== "number" ||
    !Number.isInteger(additionalCents) ||
    additionalCents <= 0
  ) {
    return { applied: false, tool: approval.tool, action: "raise_budget", error: "invalid_input" };
  }
  const isAvatar = approval.tool === AVATAR_BUDGET_APPROVAL_TOOL;
  const rawTargetId = isAvatar ? input.avatarId : input.teamId;
  const targetId = typeof rawTargetId === "string" && rawTargetId.trim().length > 0
    ? rawTargetId.trim()
    : undefined;
  if (!targetId) {
    return { applied: false, tool: approval.tool, action: "raise_budget", error: "invalid_input" };
  }
  if (targetId !== approval.target) {
    return {
      applied: false,
      tool: approval.tool,
      action: "raise_budget",
      ...(isAvatar ? { targetAvatarId: targetId } : { targetTeamId: targetId }),
      error: "action_mismatch",
    };
  }
  if (budgetRaiseAlreadyApplied(repo, approval.workspaceId, approval.id)) {
    return {
      applied: false,
      tool: approval.tool,
      action: "raise_budget",
      ...(isAvatar ? { targetAvatarId: targetId } : { targetTeamId: targetId }),
      approvalId: approval.id,
      error: "already_applied",
    };
  }
  const now = new Date(nowIso);
  if (isAvatar) {
    const avatar = avatarById(repo, approval.workspaceId, targetId);
    if (!avatar) {
      return {
        applied: false,
        tool: approval.tool,
        action: "raise_budget",
        targetAvatarId: targetId,
        error: "target_not_found",
      };
    }
    const budgetCents = avatar.budgetCents + additionalCents;
    if (budgetCents > SPEND_BUDGET_MAX_CENTS) {
      return {
        applied: false,
        tool: approval.tool,
        action: "raise_budget",
        targetAvatarId: targetId,
        error: "budget_cap_exceeded",
      };
    }
    const raised = raiseScopeEnvelope({
      repo,
      config,
      workspaceId: approval.workspaceId,
      scope: scopeForAvatar(avatar.id),
      oldBudgetCents: avatar.budgetCents,
      additionalCents,
      approvalId: approval.id,
      reason: "approval.raise_budget",
      now,
    });
    if (!raised.ok) {
      return {
        applied: false,
        tool: approval.tool,
        action: "raise_budget",
        targetAvatarId: targetId,
        approvalId: approval.id,
        error: errorForReason(raised.reasonCode),
      };
    }
    const updated = repo.db
      .prepare(
        `UPDATE avatars
            SET budget_cents = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND budget_cents = ?`,
      )
      .run(budgetCents, nowIso, avatar.id, approval.workspaceId, avatar.budgetCents);
    if (Number(updated.changes) !== 1) {
      return {
        applied: false,
        tool: approval.tool,
        action: "raise_budget",
        targetAvatarId: targetId,
        approvalId: approval.id,
        error: "budget_changed",
      };
    }
    const payload = {
      approvalId: approval.id,
      tool: approval.tool,
      action: "raise_budget",
      scopeKind: "avatar",
      scopeId: avatar.id,
      additionalCents,
      budgetCents,
      spendEnvelopeId: raised.envelope?.id ?? null,
      spendAuditId: raised.auditId ?? null,
      spendAuditHash: raised.auditHash ?? null,
      policyVersionHash: raised.policyVersionHash ?? null,
      appliedAt: nowIso,
    };
    repo.appendEvent({
      id: newId("evt"),
      workspaceId: approval.workspaceId,
      type: "spend.budget_raised",
      payloadJson: JSON.stringify(payload),
      createdAt: nowIso,
    });
    return {
      applied: true,
      tool: approval.tool,
      action: "raise_budget",
      targetAvatarId: avatar.id,
      approvalId: approval.id,
      budgetCents,
      spendEnvelopeId: raised.envelope?.id,
      spendAuditId: raised.auditId,
      spendAuditHash: raised.auditHash,
      policyVersionHash: raised.policyVersionHash,
    };
  }

  const team = getTeam(repo.db, approval.workspaceId, targetId);
  if (!team) {
    return {
      applied: false,
      tool: approval.tool,
      action: "raise_budget",
      targetTeamId: targetId,
      error: "target_not_found",
    };
  }
  const budgetCents = team.budgetCents + additionalCents;
  if (budgetCents > SPEND_BUDGET_MAX_CENTS) {
    return {
      applied: false,
      tool: approval.tool,
      action: "raise_budget",
      targetTeamId: targetId,
      error: "budget_cap_exceeded",
    };
  }
  const raised = raiseScopeEnvelope({
    repo,
    config,
    workspaceId: approval.workspaceId,
    scope: scopeForTeam(team.id),
    oldBudgetCents: team.budgetCents,
    additionalCents,
    approvalId: approval.id,
    reason: "approval.raise_budget",
    now,
  });
  if (!raised.ok) {
    return {
      applied: false,
      tool: approval.tool,
      action: "raise_budget",
      targetTeamId: targetId,
      approvalId: approval.id,
      error: errorForReason(raised.reasonCode),
    };
  }
  const updated = updateTeam(
    repo.db,
    approval.workspaceId,
    team.id,
    { budgetCents },
    nowIso,
  );
  if (!updated || updated.budgetCents !== budgetCents) {
    return {
      applied: false,
      tool: approval.tool,
      action: "raise_budget",
      targetTeamId: targetId,
      approvalId: approval.id,
      error: "budget_changed",
    };
  }
  const payload = {
    approvalId: approval.id,
    tool: approval.tool,
    action: "raise_budget",
    scopeKind: "team",
    scopeId: team.id,
    additionalCents,
    budgetCents,
    spendEnvelopeId: raised.envelope?.id ?? null,
    spendAuditId: raised.auditId ?? null,
    spendAuditHash: raised.auditHash ?? null,
    policyVersionHash: raised.policyVersionHash ?? null,
    appliedAt: nowIso,
  };
  repo.appendEvent({
    id: newId("evt"),
    workspaceId: approval.workspaceId,
    type: "spend.budget_raised",
    payloadJson: JSON.stringify(payload),
    createdAt: nowIso,
  });
  return {
    applied: true,
    tool: approval.tool,
    action: "raise_budget",
    targetTeamId: team.id,
    approvalId: approval.id,
    budgetCents,
    spendEnvelopeId: raised.envelope?.id,
    spendAuditId: raised.auditId,
    spendAuditHash: raised.auditHash,
    policyVersionHash: raised.policyVersionHash,
  };
}
