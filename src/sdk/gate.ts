import * as crypto from 'node:crypto';
import type { DirghaGateOptions, GateApprovalStatus, GateDecision } from './types.js';
import { verdictToDecision } from '../safety/decision.js';
import { canonicalizeJcs } from '../evidence/canonical.js';
import {
  approvalQuorumState,
  validateQuorumConfig,
  type ApprovalQuorumConfig,
  type ApprovalQuorumState,
  type ApprovalRecord,
} from '../approvals/model.js';
import { createDurableApprovalWaiter } from '../approvals/wait.js';

export class DirghaGate {
  private mode: 'developer' | 'safe-dev' | 'strict';
  private allowedTools?: Set<string>;
  private forbiddenTools: Set<string>;
  private onApprovalRequest?: DirghaGateOptions['onApprovalRequest'];
  private approvals?: DirghaGateOptions['approvals'];

  constructor(options: DirghaGateOptions = {}) {
    this.mode = options.mode || 'strict';
    this.allowedTools = options.allowedTools ? new Set(options.allowedTools) : undefined;
    this.forbiddenTools = new Set(
      options.forbiddenTools || [
        'rm -rf',
        'drop table',
        'delete_database',
        'transfer_funds',
        'format_disk',
        'shutdown',
      ]
    );
    this.onApprovalRequest = options.onApprovalRequest;
    this.approvals = options.approvals;
  }

  /**
   * Canonical action digest: SHA-256 over RFC 8785 JCS of `{ tool, args }`.
   *
   * Previously this hashed `JSON.stringify` with only top-level sorted keys,
   * which produced different digests for nested key order and did not match
   * the repository-wide canonical form. The digest now agrees with
   * `canonicalizeJcs` (`src/evidence/canonical.ts`) and `computeActionHash`
   * for the same payload shape. This is a deliberate, documented digest change:
   * no digest persisted by the SDK itself is compared across upgrades.
   */
  public computeActionDigest(tool: string, args: Record<string, unknown>): string {
    return crypto
      .createHash('sha256')
      .update(canonicalizeJcs({ tool, args: args ?? {} }))
      .digest('hex');
  }

  /**
   * Stamp the standard decision onto a partial decision, so every `GateDecision`
   * leaves with both the engine verdict and its standard-decision translation.
   */
  private withDecision(decision: Omit<GateDecision, 'decision'>): GateDecision {
    return { ...decision, decision: verdictToDecision(decision.verdict) };
  }

  /**
   * Evaluates a tool invocation against policy rules
   */
  public async evaluate(tool: string, args: Record<string, unknown> = {}): Promise<GateDecision> {
    const actionDigest = this.computeActionDigest(tool, args);

    // In developer mode, all calls are permitted
    if (this.mode === 'developer') {
      return this.withDecision({
        allowed: true,
        verdict: 'ALLOW',
        reason: 'Developer mode: all actions permitted',
        actionDigest,
      });
    }

    // Check allowlist
    if (this.allowedTools && !this.allowedTools.has(tool)) {
      return this.withDecision({
        allowed: false,
        verdict: 'REFUSE',
        rule: 5,
        reason: `Tool '${tool}' is not in the signed manifest allowlist`,
        actionDigest,
      });
    }

    // Check forbidden keywords across tool name and string arguments
    const serializedArgs = JSON.stringify(args).toLowerCase();
    for (const forbidden of this.forbiddenTools) {
      if (tool.toLowerCase().includes(forbidden) || serializedArgs.includes(forbidden.toLowerCase())) {
        return this.withDecision({
          allowed: false,
          verdict: 'REFUSE',
          rule: 7,
          reason: `Action blocked: contains forbidden pattern '${forbidden}'`,
          actionDigest,
        });
      }
    }

    // Check if tool is classified as irreversible
    const isIrreversible = this.isIrreversibleAction(tool, args);
    if (isIrreversible && this.mode === 'strict') {
      if (this.approvals) {
        return this.evaluateWithApprovals(tool, args, actionDigest);
      }

      if (this.onApprovalRequest) {
        const approved = await this.onApprovalRequest({ tool, args, reason: 'Irreversible action requires consent' });
        if (approved) {
          return this.withDecision({
            allowed: true,
            verdict: 'ALLOW',
            reason: 'Irreversible action approved by steward',
            approvalStatus: 'approved',
            actionDigest,
          });
        }
      }

      return this.withDecision({
        allowed: false,
        verdict: 'ESCALATE',
        rule: 14,
        reason: `Rule 14 refusal: tool '${tool}' is irreversible and requires disjoint steward quorum`,
        requiresApproval: true,
        approvalStatus: 'pending',
        actionDigest,
      });
    }

    return this.withDecision({
      allowed: true,
      verdict: 'ALLOW',
      reason: 'Action verified and compliant with policy',
      actionDigest,
    });
  }

  /**
   * Quorum-capable approval path. Creates (or resumes) a canonical approval
   * record bound to the action digest, waits for a terminal state, then
   * re-reads the persisted record and verifies the quorum itself. A waiter's
   * return value is never trusted as proof.
   */
  private async evaluateWithApprovals(
    tool: string,
    args: Record<string, unknown>,
    actionDigest: string,
  ): Promise<GateDecision> {
    const config = this.approvals!;
    const now = (): Date => config.now?.() ?? new Date();
    const quorum = config.quorum ?? null;
    const invalidQuorum = validateQuorumConfig(quorum);
    if (invalidQuorum) {
      return this.failClosed('refused', `invalid quorum configuration: ${invalidQuorum}`, actionDigest);
    }

    let record: ApprovalRecord;
    try {
      if (config.approvalId) {
        const existing = await config.store.get(config.approvalId);
        if (!existing) {
          return this.failClosed(
            'unverified',
            `approval '${config.approvalId}' was not found`,
            actionDigest,
          );
        }
        record = existing;
      } else {
        record = await config.store.request({
          workspaceId: config.workspaceId ?? 'sdk',
          kind: 'tool_action',
          requester: {
            id: config.requester?.id ?? 'dirgha-sdk-gate',
            kind: config.requester?.kind ?? 'agent',
            ...(config.requester?.label ? { label: config.requester.label } : {}),
          },
          action: {
            tool,
            action: 'invoke',
            target: config.target ?? tool,
            input: { tool, args: args ?? {} },
          },
          resource: {
            summary: config.summary ?? `SDK gate: irreversible '${tool}' requires steward approval`,
          },
          riskLevel: config.riskLevel ?? 'high',
          ttlSeconds: config.ttlSeconds ?? 900,
          ...(quorum ? { quorum } : {}),
          now: now(),
        });
      }
    } catch (error) {
      return this.failClosed(
        'request_failed',
        `approval request failed: ${error instanceof Error ? error.message : String(error)}`,
        actionDigest,
      );
    }

    const initialMismatch = this.approvalBindingMismatch(record, tool, actionDigest, quorum);
    if (initialMismatch) {
      return this.failClosed('unverified', initialMismatch, actionDigest, record.id);
    }

    const waiter =
      config.waiter ??
      createDurableApprovalWaiter(
        { get: (id) => config.store.get(id) },
        {
          ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
          ...(config.pollIntervalMs !== undefined ? { pollIntervalMs: config.pollIntervalMs } : {}),
          ...(config.verifyQuorum ? { verifyQuorum: config.verifyQuorum } : {}),
          now,
        },
      );

    let outcome: Awaited<ReturnType<typeof waiter.wait>>;
    try {
      outcome = await waiter.wait(record.id, {
        ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
        ...(config.pollIntervalMs !== undefined ? { pollIntervalMs: config.pollIntervalMs } : {}),
        ...(config.signal ? { signal: config.signal } : {}),
      });
    } catch (error) {
      return this.failClosed(
        'unverified',
        `approval wait failed: ${error instanceof Error ? error.message : String(error)}`,
        actionDigest,
        record.id,
      );
    }

    // Re-read from the store: a waiter (possibly caller-supplied) is not proof.
    let latest: ApprovalRecord | null;
    try {
      latest = await config.store.get(record.id);
    } catch (error) {
      return this.failClosed(
        'unverified',
        `approval re-read failed: ${error instanceof Error ? error.message : String(error)}`,
        actionDigest,
        record.id,
      );
    }
    if (!latest) {
      return this.failClosed(
        'unverified',
        `approval '${record.id}' disappeared while waiting`,
        actionDigest,
        record.id,
      );
    }

    const latestMismatch = this.approvalBindingMismatch(latest, tool, actionDigest, quorum);
    if (latestMismatch) {
      return this.failClosed('unverified', latestMismatch, actionDigest, latest.id);
    }

    const quorumState: ApprovalQuorumState | null = latest.quorum
      ? approvalQuorumState(latest.quorum, latest.votes ?? [])
      : null;

    if (latest.status !== 'approved') {
      const status = this.pendingStatus(latest, outcome.outcome);
      const why =
        status === 'pending'
          ? `approval '${latest.id}' is still pending`
          : `approval '${latest.id}' ended as ${status}`;
      return this.failClosed(
        status,
        `${why}${outcome.reason ? `: ${outcome.reason}` : ''}`,
        actionDigest,
        latest.id,
        quorumState,
      );
    }

    if (quorum) {
      if (!latest.quorum) {
        return this.failClosed(
          'unverified',
          `approval '${latest.id}' is approved without the required quorum record`,
          actionDigest,
          latest.id,
          quorumState,
        );
      }
      if (!config.verifyQuorum) {
        return this.failClosed(
          'unverified',
          'quorum votes cannot be verified: no quorum verifier configured',
          actionDigest,
          latest.id,
          quorumState,
        );
      }

      const votes = latest.votes ?? [];
      const distinctSignedApprovers = new Set(
        votes
          .filter((vote) => vote.outcome === 'approve' && vote.ticket)
          .map((vote) => vote.decidedBy),
      );
      if (distinctSignedApprovers.size < quorum.m) {
        return this.failClosed(
          'unverified',
          `only ${distinctSignedApprovers.size} distinct signed approvers; ${quorum.m} required`,
          actionDigest,
          latest.id,
          quorumState,
        );
      }

      let verification: Awaited<ReturnType<NonNullable<typeof config.verifyQuorum>>>;
      try {
        verification = await config.verifyQuorum({ record: latest, votes, now: now() });
      } catch (error) {
        return this.failClosed(
          'unverified',
          `quorum verification failed: ${error instanceof Error ? error.message : String(error)}`,
          actionDigest,
          latest.id,
          quorumState,
        );
      }
      if (!verification || verification.approved !== true) {
        return this.failClosed(
          'unverified',
          `quorum not verified: ${verification?.reason ?? 'unknown reason'}`,
          actionDigest,
          latest.id,
          quorumState,
        );
      }
      if (verification.quorumMet < quorum.m || verification.quorumMet !== votes.length) {
        return this.failClosed(
          'unverified',
          `quorum vote count mismatch: ${verification.quorumMet}/${votes.length}, ${quorum.m} required`,
          actionDigest,
          latest.id,
          quorumState,
        );
      }
    }

    return this.withDecision({
      allowed: true,
      verdict: 'ALLOW',
      reason: quorum
        ? `Irreversible action approved by ${quorumState?.met ?? quorum.m}-of-${quorum.n} verified steward quorum`
        : 'Irreversible action approved by steward',
      approvalStatus: 'approved',
      actionDigest,
      approvalId: latest.id,
      ...(quorumState ? { quorum: quorumState } : {}),
    });
  }

  /**
   * Checks that a persisted record is bound to exactly this action and to the
   * quorum policy the gate is configured for. A record that asks for less
   * approval than the gate requires is never accepted.
   */
  private approvalBindingMismatch(
    record: ApprovalRecord,
    tool: string,
    actionDigest: string,
    quorum: ApprovalQuorumConfig | null,
  ): string | null {
    if (record.action.tool !== tool) {
      return `approval is bound to tool '${record.action.tool}', not '${tool}'`;
    }
    if (record.action.inputDigest !== actionDigest) {
      return 'approval input digest does not match this action';
    }
    if (!record.action.s2ActionHash) {
      return 'approval has no S2 action binding';
    }
    if (quorum) {
      if (
        !record.quorum ||
        record.quorum.m !== quorum.m ||
        record.quorum.n !== quorum.n
      ) {
        return 'approval quorum configuration does not match the gate policy';
      }
    } else if (record.quorum) {
      return 'approval requires a quorum but the gate is not configured for one';
    }
    return null;
  }

  /** Exact fail-closed outcome: never reported as allowed or approved. */
  private failClosed(
    status: GateApprovalStatus,
    reason: string,
    actionDigest: string,
    approvalId?: string,
    quorum?: ApprovalQuorumState | null,
  ): GateDecision {
    return this.withDecision({
      allowed: false,
      verdict: 'ESCALATE',
      rule: 14,
      reason: `Rule 14 refusal: ${reason}`,
      requiresApproval: true,
      approvalStatus: status,
      actionDigest,
      ...(approvalId ? { approvalId } : {}),
      ...(quorum !== undefined ? { quorum } : {}),
    });
  }

  /**
   * The status to record when a wait ended without approval. A durable waiter's
   * `timeout`/`aborted`/`unverified` is preserved; anything else on a pending
   * record is honestly `pending`.
   */
  private pendingStatus(
    record: ApprovalRecord,
    waitOutcome: string,
  ): GateApprovalStatus {
    if (record.status === 'pending') {
      if (waitOutcome === 'timeout' || waitOutcome === 'aborted' || waitOutcome === 'unverified') {
        return waitOutcome;
      }
      return 'pending';
    }
    if (record.status === 'approved') return 'approved';
    return record.status;
  }

  /**
   * Helper that executes the function only if policy evaluation passes
   */
  public async execute<T>(
    tool: string,
    args: Record<string, unknown>,
    fn: () => Promise<T>
  ): Promise<{ result?: T; decision: GateDecision }> {
    const decision = await this.evaluate(tool, args);
    if (!decision.allowed) {
      return { decision };
    }
    const result = await fn();
    return { result, decision };
  }

  private isIrreversibleAction(tool: string, args: Record<string, unknown>): boolean {
    const toolLower = tool.toLowerCase();
    if (toolLower.includes('delete') || toolLower.includes('drop') || toolLower.includes('kill')) {
      return true;
    }
    if (toolLower === 'run_command' || toolLower === 'shell') {
      const cmd = String(args['cmd'] || args['command'] || '').toLowerCase();
      if (cmd.includes('rm ') || cmd.includes('git push') || cmd.includes('dd ') || cmd.includes('mkfs')) {
        return true;
      }
    }
    return false;
  }
}
