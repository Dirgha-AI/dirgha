/**
 * Every MCP `tools/call` goes through here.
 *
 * The flow is: classify the tool, apply the Lokahi file rules to the paths in
 * its arguments, then either refuse without touching the server, open a real
 * approval, or call. Either way the decision is written as a signed trace entry,
 * so what the gate decided and why is offline-verifiable after the fact.
 *
 * An ESCALATE does not call the tool. The approval is the record that a human
 * still owes a decision; calling first and asking later would make the gate
 * decorative.
 */

import type { AppContext } from "../http/context.ts";
import { conflict, forbidden, gone, notFound } from "../http/errors.ts";
import { canonicalizeJcs, sha256Hex } from "../lib/crypto.ts";
import { appendSignedTrace } from "../workspaces/files.ts";
import { createApproval, publishApprovalEvent, toApprovalDto } from "../approvals/service.ts";
import type { ApprovalRow } from "../types.ts";
import type { McpStdioClient, McpToolDefinition } from "./client.ts";
import { McpError, errorMessage } from "./errors.ts";
import { applyFileRules, classifyTool, type McpRiskClass, type McpToolRisk, type McpVerdict } from "./risk.ts";

export interface GatedToolCallInput {
  workspaceId: string;
  tool: string;
  args: unknown;
  /** Approved S2 approval id when re-submitting an ESCALATE decision after sign-off. */
  approvalId?: string;
  /** The person the decision is attributed to; null for a machine-initiated call. */
  requestedBy?: string | null;
}

export interface GatedToolCallResult {
  tool: string;
  riskClass: McpRiskClass;
  verdict: McpVerdict;
  ruleId: string;
  reason: string;
  traceId: string;
  /** Present when the verdict was ESCALATE: the pending decision, not a result. */
  approvalId?: string;
  approvalExpiresAt?: string;
  /** Present when the verdict was ALLOW and the server answered. */
  result?: unknown;
}

function findTool(tools: McpToolDefinition[], name: string): McpToolDefinition | undefined {
  return tools.find((tool) => tool.name === name);
}

/**
 * A tool the server lists is classifiable; one it does not list is a protocol
 * mismatch and is refused rather than guessed at.
 */
export function assessTool(tools: McpToolDefinition[], name: string, args: unknown): McpToolRisk & {
  verdict: McpVerdict;
  ruleId: string;
  reason: string;
} {
  const definition = findTool(tools, name);
  if (!definition) {
    return {
      tool: name,
      riskClass: "unknown",
      pathFields: [],
      verdict: "REFUSE",
      ruleId: "deny.mcp_unlisted_tool",
      reason: `"${name}" is not in this server's tools/list, so its risk cannot be assessed`,
    };
  }
  const risk = classifyTool(definition);
  const operation = risk.riskClass === "read-only" ? "read" : "write";
  const files = applyFileRules(risk, args, operation);
  return {
    ...risk,
    verdict: files.verdict,
    ruleId: files.ruleId,
    reason: files.reason,
  };
}

function refuseApprovalAndThrow(
  ctx: AppContext,
  input: GatedToolCallInput,
  detail: Record<string, unknown>,
  ruleId: string,
  reason: string,
  error: Error,
): never {
  appendSignedTrace(
    ctx,
    input.workspaceId,
    "mcp.tool_call",
    "REFUSE",
    reason,
    { ...detail, ruleId, approvalId: input.approvalId },
    input.requestedBy ?? null,
  );
  throw error;
}

function redeemApprovedExecution(
  ctx: AppContext,
  client: McpStdioClient,
  input: GatedToolCallInput,
  detail: Record<string, unknown> & { argsDigest: string },
  now: Date,
): ApprovalRow {
  ctx.repo.expireApprovals(now.toISOString());
  const approval = ctx.repo.approvalById(input.approvalId as string);
  if (!approval || approval.workspaceId !== input.workspaceId) {
    refuseApprovalAndThrow(
      ctx,
      input,
      detail,
      "deny.mcp_approval_not_found",
      `Approval "${input.approvalId}" was not found in this workspace`,
      notFound("No such approval in this workspace"),
    );
  }
  if (approval.status === "expired" || approval.status === "expired_unowned") {
    refuseApprovalAndThrow(
      ctx,
      input,
      detail,
      "deny.mcp_approval_expired",
      `Approval "${approval.id}" expired without approval`,
      gone("Approval has expired"),
    );
  }
  if (approval.status === "refused") {
    refuseApprovalAndThrow(
      ctx,
      input,
      detail,
      "deny.mcp_approval_refused",
      `Approval "${approval.id}" was refused`,
      forbidden("Approval was refused"),
    );
  }
  if (approval.status !== "approved") {
    refuseApprovalAndThrow(
      ctx,
      input,
      detail,
      "deny.mcp_approval_pending",
      `Approval "${approval.id}" is still pending a human decision`,
      conflict("Approval is still pending a human decision"),
    );
  }

  const expectedServerTool = `mcp:${client.info?.name ?? "server"}`;
  if (
    approval.tool !== expectedServerTool ||
    approval.action !== "tools/call" ||
    approval.target !== input.tool ||
    approval.hostDigest !== detail.argsDigest
  ) {
    refuseApprovalAndThrow(
      ctx,
      input,
      detail,
      "deny.mcp_approval_mismatch",
      `Approval "${approval.id}" is bound to a different server, tool, or arguments`,
      forbidden("Approval does not match this MCP server, tool, or arguments"),
    );
  }

  const redeemed = ctx.repo.redeemMcpApproval({
    approvalId: approval.id,
    workspaceId: input.workspaceId,
    tool: input.tool,
    hostDigest: detail.argsDigest,
    redeemedBy: input.requestedBy ?? null,
    redeemedAt: now.toISOString(),
  });
  if (!redeemed) {
    refuseApprovalAndThrow(
      ctx,
      input,
      detail,
      "deny.mcp_approval_reused",
      `Approval "${approval.id}" has already been redeemed`,
      conflict("Approval has already been used for an MCP tool call"),
    );
  }
  return approval;
}

export async function callToolGated(
  ctx: AppContext,
  client: McpStdioClient,
  tools: McpToolDefinition[],
  input: GatedToolCallInput,
): Promise<GatedToolCallResult> {
  const risk = assessTool(tools, input.tool, input.args);
  const now = ctx.now();
  const detail = {
    tool: input.tool,
    riskClass: risk.riskClass,
    ruleId: risk.ruleId,
    verdict: risk.verdict,
    server: client.info?.name ?? "unknown",
    argsDigest: sha256Hex(canonicalizeJcs(input.args ?? {})),
  };

  if (risk.verdict === "REFUSE") {
    const traceId = appendSignedTrace(
      ctx,
      input.workspaceId,
      "mcp.tool_call",
      "REFUSE",
      risk.reason,
      detail,
      input.requestedBy ?? null,
    );
    return {
      tool: input.tool,
      riskClass: risk.riskClass,
      verdict: "REFUSE",
      ruleId: risk.ruleId,
      reason: risk.reason,
      traceId,
    };
  }

  let approvedByHuman: ApprovalRow | undefined;
  if (risk.verdict === "ESCALATE") {
    if (input.approvalId) {
      approvedByHuman = redeemApprovedExecution(ctx, client, input, detail, now);
    } else {
      // The approval binds the exact arguments through the host digest, so an
      // approval for one call cannot be reused to run a different one.
      const approval = createApproval(
        ctx.repo,
        ctx.config,
        {
          workspaceId: input.workspaceId,
          tool: `mcp:${client.info?.name ?? "server"}`,
          action: "tools/call",
          target: input.tool,
          input: input.args ?? {},
          hostDigest: detail.argsDigest,
          ruleId: risk.ruleId,
          requestedBy: input.requestedBy ?? null,
        },
        now,
      );
      publishApprovalEvent(ctx, "approval.requested", input.workspaceId, toApprovalDto(approval, now));
      const traceId = appendSignedTrace(
        ctx,
        input.workspaceId,
        "mcp.tool_call",
        "ESCALATE",
        risk.reason,
        { ...detail, approvalId: approval.id, approvalExpiresAt: approval.expiresAt },
        input.requestedBy ?? null,
      );
      return {
        tool: input.tool,
        riskClass: risk.riskClass,
        verdict: "ESCALATE",
        ruleId: risk.ruleId,
        reason: risk.reason,
        traceId,
        approvalId: approval.id,
        approvalExpiresAt: approval.expiresAt,
      };
    }
  }

  const effectiveReason = approvedByHuman
    ? `Human approval ${approvedByHuman.id} verified; "${input.tool}" executed`
    : risk.reason;
  const allowDetail = approvedByHuman
    ? { ...detail, verdict: "ALLOW", approvalId: approvedByHuman.id }
    : detail;

  try {
    const result = await client.callTool(input.tool, input.args ?? {});
    const traceId = appendSignedTrace(
      ctx,
      input.workspaceId,
      "mcp.tool_call",
      "ALLOW",
      effectiveReason,
      allowDetail,
      input.requestedBy ?? null,
    );
    return {
      tool: input.tool,
      riskClass: risk.riskClass,
      verdict: "ALLOW",
      ruleId: risk.ruleId,
      reason: effectiveReason,
      traceId,
      ...(approvedByHuman ? { approvalId: approvedByHuman.id } : {}),
      result,
    };
  } catch (error) {
    // The decision was ALLOW; the call failed. That is recorded as its own
    // entry so the trace never claims a result that never arrived.
    appendSignedTrace(
      ctx,
      input.workspaceId,
      "mcp.tool_call_failed",
      "INFO",
      `Tool "${input.tool}" failed after being allowed: ${errorMessage(error)}`,
      { ...allowDetail, error: error instanceof McpError ? error.code : "unknown" },
      input.requestedBy ?? null,
    );
    throw error instanceof McpError
      ? error
      : new McpError("mcp_tool_error", `Tool "${input.tool}" failed: ${errorMessage(error)}`);
  }
}
