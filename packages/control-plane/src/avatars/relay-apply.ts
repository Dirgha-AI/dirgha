/**
 * Applies an approved relay (`avatar.relay`) approval to its target relay loop.
 *
 * Relay approval tools only ever open a pending approval; this module is the
 * single place where an approved one becomes a real mutation. It fails closed:
 * any tool that is not an approved `avatar.relay` approval, any unsupported
 * action, any malformed input, any missing or cross-workspace target, any
 * wrong loop state and any already-applied decision returns
 * `{ applied: false, error }` without throwing, so the decision itself (which
 * was already validly signed) is never undone.
 *
 * Supported actions:
 * - `start`: `awaiting_approval` -> `active` and dispatch initial lane legs.
 * - `raise_budget`: parked loop budget increases once; swarms resume lanes.
 * - `apply`: write the current best artifact into a configured computer root
 *   or an approved root path, journaling `best_applied`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { isRecord } from "../http/context.ts";
import type { ApprovalRow } from "../types.ts";
import { raiseScopeEnvelope, scopeForRelay } from "../spend/service.ts";
import { isValidArtifactPath } from "./relay-evaluator.ts";
import {
  RELAY_BUDGET_MAX_CENTS,
  appendRelayEvent,
  relayById,
  resumeSwarmAfterBudgetRaiseTx,
  startRelayAfterApprovalTx,
} from "./relay-store.ts";

export interface RelayApplyResult {
  applied: boolean;
  tool?: string;
  action?: string;
  targetRelayId?: string;
  approvalId?: string;
  budgetCents?: number;
  spendEnvelopeId?: string;
  spendAuditId?: string;
  spendAuditHash?: string;
  policyVersionHash?: string;
  relayStatus?: string;
  startedLegIds?: string[];
  computerId?: string;
  path?: string;
  artifactSha256?: string;
  error?: string;
}

export const RELAY_APPROVAL_TOOL = "avatar.relay";
export const RELAY_APPROVAL_RULE_ID = "avatar.relay.raise_budget";
export const RELAY_START_RULE_ID = "avatar.relay.start";
export const RELAY_APPLY_RULE_ID = "avatar.relay.apply";

function parseInput(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

/**
 * A relay apply is journaled with the decision's approval id, so a replayed
 * decision can be detected and refused instead of applying twice.
 */
function alreadyApplied(
  repo: Repository,
  workspaceId: string,
  relayId: string,
  kind: string,
  approvalId: string,
): boolean {
  const rows = repo.db
    .prepare(
      "SELECT data_json FROM avatar_relay_events WHERE relay_id = ? AND workspace_id = ? AND kind = ?",
    )
    .all(relayId, workspaceId, kind) as Array<{ data_json: unknown }>;
  for (const row of rows) {
    const data = parseInput(String(row.data_json ?? ""));
    if (isRecord(data) && data.approvalId === approvalId) return true;
  }
  return false;
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

interface RelayApplyInputBase {
  relayId: string;
}

function parseRelayInput(
  approval: ApprovalRow,
  action: string,
): { ok: true; input: Record<string, unknown>; relayId: string } | { ok: false; result: RelayApplyResult } {
  const parsed = parseInput(approval.inputJson);
  if (!isRecord(parsed)) {
    return {
      ok: false,
      result: { applied: false, tool: RELAY_APPROVAL_TOOL, action, error: "invalid_input" },
    };
  }
  const relayId = boundedString(parsed.relayId, 200);
  if (!relayId) {
    return {
      ok: false,
      result: { applied: false, tool: RELAY_APPROVAL_TOOL, action, error: "invalid_input" },
    };
  }
  return { ok: true, input: parsed, relayId };
}

function applyRaiseBudget(
  repo: Repository,
  approval: ApprovalRow,
  input: Record<string, unknown>,
  relayId: string,
  nowIso: string,
  config?: AppConfig,
): RelayApplyResult {
  const action = "raise_budget";
  const additionalCents = input.additionalCents;
  if (
    typeof additionalCents !== "number" ||
    !Number.isInteger(additionalCents) ||
    additionalCents <= 0
  ) {
    return { applied: false, tool: RELAY_APPROVAL_TOOL, action, error: "invalid_input" };
  }
  if (relayId !== approval.target) {
    return {
      applied: false,
      tool: RELAY_APPROVAL_TOOL,
      action,
      targetRelayId: relayId,
      error: "action_mismatch",
    };
  }

  return repo.transaction(() => {
    const relay = relayById(repo, approval.workspaceId, relayId);
    if (!relay) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "target_not_found" };
    }
    if (alreadyApplied(repo, approval.workspaceId, relayId, "budget_raised", approval.id)) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, approvalId: approval.id, error: "already_applied" };
    }
    if (relay.status !== "parked") {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "not_parked" };
    }
    const budgetCents = relay.budgetCents + additionalCents;
    if (budgetCents > RELAY_BUDGET_MAX_CENTS) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "budget_cap_exceeded" };
    }

    let spendRaise: ReturnType<typeof raiseScopeEnvelope> | null = null;
    if (config) {
      spendRaise = raiseScopeEnvelope({
        repo,
        config,
        workspaceId: approval.workspaceId,
        scope: scopeForRelay(relay.id),
        oldBudgetCents: relay.budgetCents,
        additionalCents,
        approvalId: approval.id,
        reason: "approval.raise_budget",
        now: new Date(nowIso),
      });
      if (!spendRaise.ok) {
        const mapped = spendRaise.reasonCode === "APPROVAL_ALREADY_APPLIED"
          ? "already_applied"
          : (spendRaise.reasonCode ?? "spend_raise_failed").toLowerCase();
        return {
          applied: false,
          tool: RELAY_APPROVAL_TOOL,
          action,
          targetRelayId: relayId,
          approvalId: approval.id,
          error: mapped,
        };
      }
    }

    const updated = repo.db
      .prepare(
        `UPDATE avatar_relays
            SET budget_cents = ?, status = 'active', updated_at = ?
          WHERE id = ? AND workspace_id = ? AND status = 'parked'`,
      )
      .run(budgetCents, nowIso, relay.id, approval.workspaceId);
    if (Number(updated.changes) !== 1) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "not_parked" };
    }

    if (spendRaise?.ok) {
      appendRelayEvent(
        repo,
        relay.id,
        approval.workspaceId,
        "spend_caps_raised",
        {
          approvalId: approval.id,
          envelopeId: spendRaise.envelope?.id ?? null,
          auditId: spendRaise.auditId ?? null,
          auditHash: spendRaise.auditHash ?? null,
          policyVersionHash: spendRaise.policyVersionHash ?? null,
          previousBudgetCents: relay.budgetCents,
          additionalCents,
          budgetCents,
        },
        nowIso,
      );
    }
    appendRelayEvent(
      repo,
      relay.id,
      approval.workspaceId,
      "budget_raised",
      { approvalId: approval.id, additionalCents, budgetCents },
      nowIso,
    );
    if (relay.mode === "swarm") {
      const reactivated = relayById(repo, approval.workspaceId, relay.id);
      if (reactivated) resumeSwarmAfterBudgetRaiseTx(repo, reactivated, nowIso);
    }
    return {
      applied: true,
      tool: RELAY_APPROVAL_TOOL,
      action,
      targetRelayId: relayId,
      approvalId: approval.id,
      budgetCents,
      ...(spendRaise?.ok
        ? {
            spendEnvelopeId: spendRaise.envelope?.id,
            spendAuditId: spendRaise.auditId,
            spendAuditHash: spendRaise.auditHash,
            policyVersionHash: spendRaise.policyVersionHash,
          }
        : {}),
    };
  });
}

function applyStart(
  repo: Repository,
  approval: ApprovalRow,
  input: Record<string, unknown>,
  relayId: string,
  nowIso: string,
): RelayApplyResult {
  const action = "start";
  if (Object.keys(input).some((key) => key !== "relayId")) {
    return { applied: false, tool: RELAY_APPROVAL_TOOL, action, error: "invalid_input" };
  }
  if (relayId !== approval.target) {
    return {
      applied: false,
      tool: RELAY_APPROVAL_TOOL,
      action,
      targetRelayId: relayId,
      error: "action_mismatch",
    };
  }
  return repo.transaction(() => {
    const relay = relayById(repo, approval.workspaceId, relayId);
    if (!relay) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "target_not_found" };
    }
    if (alreadyApplied(repo, approval.workspaceId, relayId, "relay_started", approval.id)) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, approvalId: approval.id, error: "already_applied" };
    }
    if (relay.status !== "awaiting_approval") {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "not_awaiting_approval" };
    }
    const started = startRelayAfterApprovalTx(repo, relay, approval.id, nowIso);
    if (!started) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "not_awaiting_approval" };
    }
    return {
      applied: true,
      tool: RELAY_APPROVAL_TOOL,
      action,
      targetRelayId: relayId,
      approvalId: approval.id,
      relayStatus: started.relay.status,
      startedLegIds: started.legs.map((leg) => leg.id),
    };
  });
}

function applyBestArtifact(
  repo: Repository,
  approval: ApprovalRow,
  input: Record<string, unknown>,
  relayId: string,
  nowIso: string,
): RelayApplyResult {
  const action = "apply";
  const computerId =
    input.computerId === undefined || input.computerId === null
      ? undefined
      : boundedString(input.computerId, 200);
  const rootPath =
    input.rootPath === undefined || input.rootPath === null
      ? undefined
      : boundedString(input.rootPath, 1000);
  const outputPath =
    input.outputPath === undefined || input.outputPath === null
      ? undefined
      : boundedString(input.outputPath, 200);
  if (
    (input.computerId !== undefined && input.computerId !== null && !computerId) ||
    (input.rootPath !== undefined && input.rootPath !== null && !rootPath) ||
    (input.outputPath !== undefined && input.outputPath !== null && !outputPath) ||
    (!computerId && !rootPath) ||
    (outputPath !== undefined && !isValidArtifactPath(outputPath))
  ) {
    return { applied: false, tool: RELAY_APPROVAL_TOOL, action, error: "invalid_input" };
  }
  if (relayId !== approval.target) {
    return {
      applied: false,
      tool: RELAY_APPROVAL_TOOL,
      action,
      targetRelayId: relayId,
      error: "action_mismatch",
    };
  }

  return repo.transaction(() => {
    const relay = relayById(repo, approval.workspaceId, relayId);
    if (!relay) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "target_not_found" };
    }
    if (alreadyApplied(repo, approval.workspaceId, relayId, "best_applied", approval.id)) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, approvalId: approval.id, error: "already_applied" };
    }
    if (relay.status === "cancelled" || relay.status === "awaiting_approval") {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "relay_not_started" };
    }
    if (relay.bestArtifact === null) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "no_artifact" };
    }

    let root = rootPath;
    if (computerId) {
      const row = repo.db
        .prepare("SELECT * FROM avatar_computers WHERE id = ? AND workspace_id = ?")
        .get(computerId, approval.workspaceId) as Record<string, unknown> | undefined;
      if (!row) {
        return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "computer_not_found" };
      }
      const computerAvatarId = typeof row.avatar_id === "string" ? row.avatar_id : "";
      if (relay.avatarId && computerAvatarId !== relay.avatarId) {
        return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "computer_not_found" };
      }
      const kind = typeof row.kind === "string" ? row.kind : "";
      if (kind !== "local" && kind !== "worktree") {
        return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "computer_unsupported" };
      }
      const computerRoot = typeof row.root_path === "string" ? row.root_path.trim() : "";
      if (!computerRoot) {
        return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "computer_unsupported" };
      }
      root = computerRoot;
    }
    if (!root) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "invalid_input" };
    }
    const relativePath = outputPath ?? relay.artifactPath;
    if (!isValidArtifactPath(relativePath)) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "invalid_input" };
    }
    const resolvedRoot = resolve(root);
    const resolvedTarget = resolve(resolvedRoot, relativePath);
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "path_unsafe" };
    }
    const artifactSha256 = relay.bestSha256 ?? "";
    try {
      mkdirSync(dirname(resolvedTarget), { recursive: true });
      writeFileSync(resolvedTarget, relay.bestArtifact, "utf8");
    } catch {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action, targetRelayId: relayId, error: "write_failed" };
    }
    repo.db
      .prepare("UPDATE avatar_relays SET applied_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?")
      .run(nowIso, nowIso, relay.id, approval.workspaceId);
    appendRelayEvent(
      repo,
      relay.id,
      approval.workspaceId,
      "best_applied",
      {
        approvalId: approval.id,
        computerId: computerId ?? null,
        path: relativePath,
        artifactSha256,
        score: relay.bestScore,
        actor: approval.decidedBy ?? null,
      },
      nowIso,
    );
    return {
      applied: true,
      tool: RELAY_APPROVAL_TOOL,
      action,
      targetRelayId: relayId,
      approvalId: approval.id,
      ...(computerId ? { computerId } : {}),
      path: relativePath,
      artifactSha256,
    };
  });
}

/**
 * Apply an approved `avatar.relay` decision exactly once. Every action is
 * fail-closed: unknown actions, malformed or mismatched input, wrong loop
 * state and replays return `{ applied: false, error }` without mutating.
 */
export function applyApprovedRelayAction(
  repo: Repository,
  approval: ApprovalRow,
  nowIso: string,
  config?: AppConfig,
): RelayApplyResult {
  if (approval.tool !== RELAY_APPROVAL_TOOL) {
    return { applied: false, error: "not_relay_action" };
  }
  if (approval.status !== "approved") {
    return { applied: false, error: "not_approved" };
  }
  const action = approval.action;
  if (action !== "raise_budget" && action !== "start" && action !== "apply") {
    return { applied: false, tool: RELAY_APPROVAL_TOOL, action, error: "unknown_action" };
  }
  const parsed = parseRelayInput(approval, action);
  if (!parsed.ok) return parsed.result;

  if (action === "raise_budget") {
    return applyRaiseBudget(repo, approval, parsed.input, parsed.relayId, nowIso, config);
  }
  if (action === "start") {
    return applyStart(repo, approval, parsed.input, parsed.relayId, nowIso);
  }
  return applyBestArtifact(repo, approval, parsed.input, parsed.relayId, nowIso);
}

// Kept for callers that import the base input type name.
export type RelayApprovalInput = RelayApplyInputBase;
