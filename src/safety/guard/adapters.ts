/**
 * Guard module adapters.
 *
 * Modules translate their own call shape into a canonical GuardCall and use
 * one engine + one decision log. In-repo concrete adapters:
 *   - Dirgha CLI/runner: ToolCall -> Guard (via extractToolIntent)
 *   - MCP tool call: {name, arguments} -> Guard
 *   - Savvy computer-use gate: savvy_* MCP tool calls -> Guard
 *
 * Mail and clinical modules use `createGuardAdapter` with their own
 * `translate` function and (optionally) module-specific rules passed to
 * `createGuard({ rules })`. See docs/GUARD.md for the mapping contract.
 */

import type { ToolCall } from "../../kernel/types.js";
import type { DecisionAuditResolution } from "../decision-audit.js";
import { extractToolIntent } from "../lokahi-runtime.js";
import type { GuardEngine } from "./engine.js";
import type {
  GuardDecisionLog,
  GuardDecisionLogRecord,
} from "./decision-log.js";
import type {
  ExplainLevel,
  GuardCall,
  GuardDecision,
  GuardMaskingSummary,
} from "./types.js";

export interface GuardAdapterCheckOptions {
  explain?: ExplainLevel;
  sessionId?: string;
  callId?: string;
}

export interface GuardAdapterEnforceOptions extends GuardAdapterCheckOptions {
  latencyMs?: number;
  mode?: string;
  approvalMode?: string;
  sandbox?: { mode: string; networkAllowed: boolean };
  writableRoots?: string[];
  resolution?: DecisionAuditResolution;
}

export interface GuardAdapterOutcome {
  decision: GuardDecision;
  /** True only when a decision-log record (and its audit entry) was written. */
  logged: boolean;
  logRecord?: GuardDecisionLogRecord;
  auditError?: string;
}

export interface GuardAdapter<TCall> {
  readonly module: string;
  toGuardCall(call: TCall): GuardCall;
  check(call: TCall, opts?: GuardAdapterCheckOptions): GuardDecision;
  /**
   * Evaluate and, when a decision log is configured, append one chained log
   * record + permission-decision audit entry. Log/audit failure fails closed:
   * allow/ask decisions downgrade to deny (`guard.audit_unavailable`); deny
   * decisions stay deny.
   */
  enforce(
    call: TCall,
    opts?: GuardAdapterEnforceOptions,
  ): Promise<GuardAdapterOutcome>;
}

export interface CreateGuardAdapterOptions<TCall> {
  module: string;
  guard: GuardEngine;
  log?: GuardDecisionLog;
  translate: (call: TCall) => GuardCall;
  explain?: ExplainLevel;
}

export function createGuardAdapter<TCall>(
  opts: CreateGuardAdapterOptions<TCall>,
): GuardAdapter<TCall> {
  const toGuardCall = (call: TCall): GuardCall => opts.translate(call);

  const check = (
    call: TCall,
    checkOpts?: GuardAdapterCheckOptions,
  ): GuardDecision =>
    opts.guard.check(toGuardCall(call), {
      explain: checkOpts?.explain ?? opts.explain ?? "fails",
    });

  return {
    module: opts.module,
    toGuardCall,
    check,
    async enforce(call, enforceOpts) {
      const guardCall = toGuardCall(call);
      const level = enforceOpts?.explain ?? opts.explain ?? "fails";
      let decision = opts.guard.check(guardCall, { explain: level });
      if (!opts.log) {
        return { decision, logged: false };
      }
      try {
        const record = await opts.log.append({
          decision,
          call: guardCall,
          module: opts.module,
          ...(enforceOpts?.sessionId !== undefined
            ? { sessionId: enforceOpts.sessionId }
            : {}),
          ...(enforceOpts?.callId !== undefined
            ? { callId: enforceOpts.callId }
            : guardCall.id !== undefined
              ? { callId: guardCall.id }
              : {}),
          ...(enforceOpts?.latencyMs !== undefined
            ? { latencyMs: enforceOpts.latencyMs }
            : {}),
          ...(enforceOpts?.mode !== undefined ? { mode: enforceOpts.mode } : {}),
          ...(enforceOpts?.approvalMode !== undefined
            ? { approvalMode: enforceOpts.approvalMode }
            : {}),
          ...(enforceOpts?.sandbox !== undefined
            ? { sandbox: enforceOpts.sandbox }
            : {}),
          ...(enforceOpts?.writableRoots !== undefined
            ? { writableRoots: enforceOpts.writableRoots }
            : {}),
          ...(enforceOpts?.resolution !== undefined
            ? { resolution: enforceOpts.resolution }
            : {}),
        });
        return { decision, logged: true, logRecord: record };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (decision.effect !== "deny") {
          decision = opts.guard.failClosed(
            guardCall,
            "guard.audit_unavailable",
            `audit_unavailable: ${message}`,
            { explain: level },
          );
        }
        return { decision, logged: false, auditError: message };
      }
    },
  };
}

function asRecord(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return undefined;
}

export function translateToolCall(call: ToolCall, cwd: string): GuardCall {
  const intent = extractToolIntent(call, cwd);
  const inputs = asRecord(call.input);
  const metadata: Record<string, unknown> = {};
  if (intent.isS2Critical) metadata.critical = true;
  if (intent.jurisdiction !== undefined) metadata.jurisdiction = intent.jurisdiction;
  if (intent.estimatedSpendUsd !== undefined) {
    metadata.estimatedSpendUsd = intent.estimatedSpendUsd;
  }
  const callInputs: Record<string, unknown> | undefined =
    inputs ?? (call.input === undefined ? undefined : { value: call.input });
  return {
    id: call.id,
    tool: intent.check.tool,
    action: intent.check.action,
    target: intent.check.target,
    ...(callInputs !== undefined ? { inputs: callInputs } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

export interface ToolCallGuardAdapterOptions {
  guard: GuardEngine;
  log?: GuardDecisionLog;
  cwd: string;
  module?: string;
  explain?: ExplainLevel;
}

/** Dirgha CLI / runner adapter: ToolCall (including MCP tools) -> Guard. */
export function createToolCallGuardAdapter(
  opts: ToolCallGuardAdapterOptions,
): GuardAdapter<ToolCall> {
  return createGuardAdapter<ToolCall>({
    module: opts.module ?? "dirgha-cli",
    guard: opts.guard,
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.explain ? { explain: opts.explain } : {}),
    translate: (call) => translateToolCall(call, opts.cwd),
  });
}

export interface McpToolCall {
  id?: string;
  name: string;
  arguments?: unknown;
}

export interface McpGuardAdapterOptions {
  guard: GuardEngine;
  log?: GuardDecisionLog;
  cwd: string;
  module?: string;
  explain?: ExplainLevel;
}

/** Generic MCP tool-call adapter: {name, arguments} -> Guard. */
export function createMcpGuardAdapter(
  opts: McpGuardAdapterOptions,
): GuardAdapter<McpToolCall> {
  return createGuardAdapter<McpToolCall>({
    module: opts.module ?? "mcp",
    guard: opts.guard,
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.explain ? { explain: opts.explain } : {}),
    translate: (call) =>
      translateToolCall(
        {
          id: call.id ?? "mcp-call",
          name: call.name,
          input: call.arguments ?? {},
        },
        opts.cwd,
      ),
  });
}

/** Savvy computer-use MCP gate adapter (savvy_* tools). */
export function createSavvyGuardAdapter(
  opts: Omit<McpGuardAdapterOptions, "module">,
): GuardAdapter<McpToolCall> {
  return createMcpGuardAdapter({ ...opts, module: "savvy" });
}

export type { GuardMaskingSummary };
