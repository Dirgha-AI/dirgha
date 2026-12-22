import type { Decision } from '../safety/decision.js';
import type {
  ApprovalQuorumConfig,
  ApprovalQuorumState,
  ApprovalRecord,
  ApprovalRiskLevel,
  ApprovalRequesterKind,
  QuorumVerifier,
  RequestApprovalInput,
} from '../approvals/model.js';
import type { ApprovalWaiter } from '../approvals/wait.js';

export type GateVerdict = 'ALLOW' | 'REFUSE' | 'ESCALATE';

/**
 * Terminal (or explicitly non-terminal) approval state attached to a decision.
 *
 * `pending`/`approved`/`refused`/`not_requested` are the historic values; the
 * remaining values are the exact durable approval outcome when the gate waits
 * on a canonical approval record. Unknown or untrusted outcomes are never
 * reported as `approved`.
 */
export type GateApprovalStatus =
  | 'pending'
  | 'approved'
  | 'refused'
  | 'not_requested'
  | 'denied'
  | 'expired'
  | 'cancelled'
  | 'timeout'
  | 'aborted'
  | 'unverified'
  | 'request_failed';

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
  approvalStatus?: GateApprovalStatus;
  actionDigest?: string;
  /** Canonical approval id when the decision came from an approval record. */
  approvalId?: string;
  /** Quorum progress at the time the decision was made, when applicable. */
  quorum?: ApprovalQuorumState | null;
  receipt?: Record<string, unknown>;
}

/**
 * The store capability the quorum-backed gate needs. Both `LocalApprovalStore`
 * and a durable queue adapter satisfy it.
 */
export interface GateApprovalStore {
  request(input: RequestApprovalInput): Promise<ApprovalRecord>;
  get(id: string): Promise<ApprovalRecord | null>;
}

/**
 * Quorum-backed approval configuration for `DirghaGate`.
 *
 * When present, an irreversible action in strict mode creates a canonical
 * `tool_action` approval record bound to the gate's action digest and waits for
 * a terminal decision. A boolean `onApprovalRequest` callback is never used as
 * proof of quorum; when this object is configured the durable record is the
 * only approval path.
 *
 * Approver tickets must bind `computeActionHash(tool, { tool, args })`: the
 * record's `action.input` is the same `{ tool, args }` payload the gate
 * digests, so `record.action.inputDigest === gate.computeActionDigest(tool,
 * args)` and `record.action.s2ActionHash` is the exact ticket binding.
 */
export interface GateApprovalsOptions {
  store: GateApprovalStore;
  /** m-of-n quorum stored on the request. Absent keeps the single-approver path. */
  quorum?: ApprovalQuorumConfig | null;
  /**
   * Re-verifies persisted quorum votes before the gate allows the action.
   * Required whenever `quorum` requires more than one approver; without it a
   * quorum approval fails closed as `unverified`.
   */
  verifyQuorum?: QuorumVerifier;
  /** Injected waiter. Defaults to the durable polling waiter over `store`. */
  waiter?: ApprovalWaiter;
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Clock for the approval window and quorum verification; defaults to wall clock. */
  now?: () => Date;
  /** Reattach to an existing approval (e.g. after a restart) instead of creating one. */
  approvalId?: string;
  workspaceId?: string;
  requester?: { id: string; kind?: ApprovalRequesterKind; label?: string };
  target?: string;
  riskLevel?: ApprovalRiskLevel;
  summary?: string;
  ttlSeconds?: number;
  /** Abort the wait; ends as `aborted` and fails closed. */
  signal?: AbortSignal;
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
   * Custom approval handler for human-in-the-loop escalation.
   *
   * Kept for backward compatibility on the single-approver path. When
   * `approvals` is configured this callback is not consulted: a boolean is not
   * proof of quorum.
   */
  onApprovalRequest?: (action: { tool: string; args: Record<string, unknown>; reason: string }) => Promise<boolean>;

  /**
   * Canonical, quorum-capable approval path. When absent, behaviour is the
   * historic boolean callback / escalate path.
   */
  approvals?: GateApprovalsOptions;
}
