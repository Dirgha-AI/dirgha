import type { Decision } from '../safety/decision.js';

export type GateVerdict = 'ALLOW' | 'REFUSE' | 'ESCALATE';

export interface GateDecision {
  allowed: boolean;
  verdict: GateVerdict;
  /**
   * The standard decision (`allow` | `deny` | `indeterminate` | `not_applicable`),
   * derived from `verdict` by `safety/decision.ts`. This is the value an
   * integrator who knows Cedar / XACML / Cerbos should read; `verdict` stays the
   * engine's own string for compatibility.
   */
  decision: Decision;
  reason: string;
  rule?: number;
  requiresApproval?: boolean;
  approvalStatus?: 'pending' | 'approved' | 'refused' | 'not_requested';
  actionDigest?: string;
  receipt?: Record<string, unknown>;
}

export interface DirghaGateOptions {
  /**
   * Governance profile:
   * - 'developer': zero friction, log advisory only
   * - 'safe-dev': advisory logging with high-risk prompts
   * - 'strict': fail-closed, irreversible actions require approval
   */
  mode?: 'developer' | 'safe-dev' | 'strict';

  /**
   * Path to signed Lokahi manifest JSON
   */
  manifestPath?: string;

  /**
   * Path to append-only audit ledger JSONL
   */
  ledgerPath?: string;

  /**
   * Explicit allowlist of tool names
   */
  allowedTools?: string[];

  /**
   * Explicit denylist of tool names or shell commands
   */
  forbiddenTools?: string[];

  /**
   * Custom approval handler for human-in-the-loop escalation
   */
  onApprovalRequest?: (action: { tool: string; args: Record<string, unknown>; reason: string }) => Promise<boolean>;
}
