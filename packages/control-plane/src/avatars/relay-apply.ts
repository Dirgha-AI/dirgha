/**
 * Applies an approved relay (`avatar.relay`) approval to its target relay loop.
 *
 * Relay approval tools only ever open a pending approval; this module is the
 * single place where an approved one becomes a real mutation. It fails closed:
 * any tool that is not an approved `avatar.relay` approval, any unsupported
 * action, any malformed input, any missing or cross-workspace target, any
 * non-parked loop and any already-applied decision returns
 * `{ applied: false, error }` without throwing, so the decision itself (which
 * was already validly signed) is never undone.
 */

import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { isRecord } from "../http/context.ts";
import type { ApprovalRow } from "../types.ts";
import { raiseScopeEnvelope, scopeForRelay } from "../spend/service.ts";
import { RELAY_BUDGET_MAX_CENTS, appendRelayEvent, relayById } from "./relay-store.ts";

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
  error?: string;
}

export const RELAY_APPROVAL_TOOL = "avatar.relay";
export const RELAY_APPROVAL_RULE_ID = "avatar.relay.raise_budget";

function parseInput(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

/**
 * A raise-budget apply is journaled as a `budget_raised` relay event carrying
 * the decision's approval id, so a replayed decision can be detected and
 * refused instead of applying twice.
 */
function raiseAlreadyApplied(
  repo: Repository,
  workspaceId: string,
  relayId: string,
  approvalId: string,
): boolean {
  const rows = repo.db
    .prepare(
      "SELECT data_json FROM avatar_relay_events WHERE relay_id = ? AND workspace_id = ? AND kind = 'budget_raised'",
    )
    .all(relayId, workspaceId) as Array<{ data_json: unknown }>;
  for (const row of rows) {
    const data = parseInput(String(row.data_json ?? ""));
    if (isRecord(data) && data.approvalId === approvalId) return true;
  }
  return false;
}

/**
 * Apply an approved `avatar.relay` `raise_budget` decision exactly once: the
 * budget rises by the approved amount, a parked loop becomes active and a
 * `budget_raised` event records `{ approvalId, additionalCents, budgetCents }`.
 * No leg is auto-enqueued by this slice; the P0 enqueue helper is internal to
 * the scoring loop.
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
  if (approval.action !== "raise_budget") {
    return { applied: false, tool: RELAY_APPROVAL_TOOL, action: approval.action, error: "unknown_action" };
  }

  const input = parseInput(approval.inputJson);
  if (!isRecord(input)) {
    return { applied: false, tool: RELAY_APPROVAL_TOOL, action: "raise_budget", error: "invalid_input" };
  }
  const relayId =
    typeof input.relayId === "string" && input.relayId.trim().length > 0
      ? input.relayId.trim()
      : undefined;
  const additionalCents = input.additionalCents;
  if (
    !relayId ||
    typeof additionalCents !== "number" ||
    !Number.isInteger(additionalCents) ||
    additionalCents <= 0
  ) {
    return { applied: false, tool: RELAY_APPROVAL_TOOL, action: "raise_budget", error: "invalid_input" };
  }

  // The signed approval binds action/target to the canonical input. Refuse to
  // act if the stored input disagrees, rather than guessing which one is true.
  if (relayId !== approval.target) {
    return {
      applied: false,
      tool: RELAY_APPROVAL_TOOL,
      action: "raise_budget",
      targetRelayId: relayId,
      error: "action_mismatch",
    };
  }

  return repo.transaction(() => {
    const relay = relayById(repo, approval.workspaceId, relayId);
    if (!relay) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action: "raise_budget", targetRelayId: relayId, error: "target_not_found" };
    }
    if (raiseAlreadyApplied(repo, approval.workspaceId, relayId, approval.id)) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action: "raise_budget", targetRelayId: relayId, approvalId: approval.id, error: "already_applied" };
    }
    if (relay.status !== "parked") {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action: "raise_budget", targetRelayId: relayId, error: "not_parked" };
    }
    const budgetCents = relay.budgetCents + additionalCents;
    if (budgetCents > RELAY_BUDGET_MAX_CENTS) {
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action: "raise_budget", targetRelayId: relayId, error: "budget_cap_exceeded" };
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
          action: "raise_budget",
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
      return { applied: false, tool: RELAY_APPROVAL_TOOL, action: "raise_budget", targetRelayId: relayId, error: "not_parked" };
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
    return {
      applied: true,
      tool: RELAY_APPROVAL_TOOL,
      action: "raise_budget",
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
