/**
 * What an ACP permission request becomes here.
 *
 * ALLOW answers the agent's permission request as granted. REFUSE answers it
 * denied *with the policy reason*, so the agent can adapt instead of retrying
 * blindly. ESCALATE creates a real S2 approval — the same 45-second,
 * fail-closed queue the rest of the product uses — and only a recorded human
 * decision inside the window turns it into a grant.
 */

import type { AppContext } from "../http/context.ts";
import { canonicalizeJcs, sha256Hex } from "../lib/crypto.ts";
import { createApproval, publishApprovalEvent, toApprovalDto } from "../approvals/service.ts";
import type { ApprovalRow } from "../types.ts";
import { expireApprovalsAndWakeWaits } from "../automations/store.ts";
import type { AcpPolicyEngine, AcpToolIntent, AcpVerdict, AcpVerdictKind } from "./engine.ts";

export interface GateDecision {
  verdict: AcpVerdictKind;
  ruleId: string;
  reason: string;
  tool: string;
  action: string;
  target: string;
  /** Present when the verdict was ESCALATE. */
  approvalId?: string;
  approvalStatus?: "approved" | "refused" | "expired";
  decidedBy?: string | null;
  decidedAt?: string | null;
  /** Milliseconds the escalation waited for a human. */
  waitedMs?: number;
}

export interface GateRequest {
  intent: AcpToolIntent;
  cwd: string;
  workspaceId: string;
  requestedBy: string;
  /** Called once the approval exists, so the session can stream `tool_start`. */
  onApproval?(approval: ApprovalRow): void;
}

const POLL_INTERVAL_MS = 200;

export class AcpGate {
  private readonly engine: AcpPolicyEngine;
  private readonly ctx: AppContext;

  constructor(engine: AcpPolicyEngine, ctx: AppContext) {
    this.engine = engine;
    this.ctx = ctx;
  }

  /** Evaluate one call and, when the policy says so, wait for a human. */
  async decide(request: GateRequest): Promise<GateDecision> {
    let verdict: AcpVerdict;
    try {
      verdict = this.engine.evaluate(request.intent, request.cwd);
    } catch (error) {
      // Fail closed: an engine that cannot answer is a refusal, and it says why.
      return {
        verdict: "REFUSE",
        ruleId: "lokahi.engine_unavailable",
        reason: `policy engine unavailable: ${error instanceof Error ? error.message : String(error)}`,
        tool: request.intent.tool,
        action: "exec",
        target: "",
      };
    }

    const base: GateDecision = {
      verdict: verdict.verdict,
      ruleId: verdict.ruleId,
      reason: verdict.reason,
      tool: verdict.tool,
      action: verdict.action,
      target: verdict.target,
    };
    if (verdict.verdict !== "ESCALATE") return base;

    const approval = this.openApproval(request, verdict);
    request.onApproval?.(approval);
    const startedAt = Date.now();
    const decided = await this.waitForDecision(approval.id, approval.expiresAt);
    return {
      ...base,
      approvalId: approval.id,
      approvalStatus: decided.status,
      decidedBy: decided.decidedBy,
      decidedAt: decided.decidedAt,
      waitedMs: Date.now() - startedAt,
      verdict: decided.status === "approved" ? "ALLOW" : "REFUSE",
      reason:
        decided.status === "approved"
          ? `human approval ${approval.id} recorded within the ${approval.ttlSeconds}s window`
          : decided.status === "refused"
            ? `human approval ${approval.id} was refused`
            : `approval ${approval.id} expired unapproved after ${approval.ttlSeconds}s; silence is refusal`,
      ruleId: verdict.ruleId,
    };
  }

  private openApproval(request: GateRequest, verdict: AcpVerdict): ApprovalRow {
    const input = {
      source: "acp-session",
      tool: request.intent.tool,
      action: verdict.action,
      target: verdict.target,
      rawInput: (request.intent.input ?? {}) as unknown,
      ruleId: verdict.ruleId,
      reason: verdict.reason,
    };
    const now = this.ctx.now();
    const row = createApproval(
      this.ctx.repo,
      this.ctx.config,
      {
        workspaceId: request.workspaceId,
        tool: request.intent.tool,
        action: verdict.action,
        target: verdict.target.slice(0, 500),
        input,
        hostDigest: sha256Hex(canonicalizeJcs(input)),
        ruleId: verdict.ruleId,
        ttlSeconds: this.ctx.config.approvalTtlSeconds,
        requestedBy: request.requestedBy,
      },
      now,
    );
    publishApprovalEvent(this.ctx, "approval.requested", request.workspaceId, toApprovalDto(row, now));
    return row;
  }

  /**
   * Poll the approval row until it is decided or the window closes. The window
   * is the server's own `expiresAt`, so a clock difference cannot extend it.
   */
  private async waitForDecision(
    approvalId: string,
    expiresAt: string,
  ): Promise<{ status: "approved" | "refused" | "expired"; decidedBy: string | null; decidedAt: string | null }> {
    const deadline = Date.parse(expiresAt);
    for (;;) {
      const row = this.ctx.repo.approvalById(approvalId);
      if (!row) return { status: "expired", decidedBy: null, decidedAt: null };
      if (row.status === "approved" || row.status === "refused") {
        return { status: row.status, decidedBy: row.decidedBy, decidedAt: row.decidedAt };
      }
      if (row.status === "expired" || Date.now() >= deadline) {
        expireApprovalsAndWakeWaits(this.ctx.repo, this.ctx.now().toISOString());
        return { status: "expired", decidedBy: null, decidedAt: null };
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }
}
