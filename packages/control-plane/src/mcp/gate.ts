/**
 * Every MCP `tools/call` goes through here.
 *
 * The flow is: classify the tool, apply the LOKAHI file rules to the paths in
 * its arguments, then either refuse without touching the server, open a real
 * approval, or call. Either way the decision is written as a signed trace entry,
 * so what the gate decided and why is offline-verifiable after the fact.
 *
 * An ESCALATE does not call the tool. The approval is the record that a human
 * still owes a decision; calling first and asking later would make the gate
 * decorative.
 */

import type { AppContext } from "../http/context.ts";
import { canonicalizeJcs, sha256Hex } from "../lib/crypto.ts";
import { appendSignedTrace } from "../workspaces/files.ts";
import { createApproval } from "../approvals/service.ts";
import type { McpStdioClient, McpToolDefinition } from "./client.ts";
import { McpError, errorMessage } from "./errors.ts";
import { applyFileRules, classifyTool, type McpRiskClass, type McpToolRisk, type McpVerdict } from "./risk.ts";

export interface GatedToolCallInput {
  workspaceId: string;
  tool: string;
  args: unknown;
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

  if (risk.verdict === "ESCALATE") {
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
        hostDigest: sha256Hex(canonicalizeJcs(input.args ?? {})),
        ruleId: risk.ruleId,
        requestedBy: input.requestedBy ?? null,
      },
      now,
    );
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

  try {
    const result = await client.callTool(input.tool, input.args ?? {});
    const traceId = appendSignedTrace(
      ctx,
      input.workspaceId,
      "mcp.tool_call",
      "ALLOW",
      risk.reason,
      detail,
      input.requestedBy ?? null,
    );
    return {
      tool: input.tool,
      riskClass: risk.riskClass,
      verdict: "ALLOW",
      ruleId: risk.ruleId,
      reason: risk.reason,
      traceId,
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
      { ...detail, error: error instanceof McpError ? error.code : "unknown" },
      input.requestedBy ?? null,
    );
    throw error instanceof McpError
      ? error
      : new McpError("mcp_tool_error", `Tool "${input.tool}" failed: ${errorMessage(error)}`);
  }
}
