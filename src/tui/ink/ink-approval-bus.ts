/**
 * Ink-native approval bus.
 *
 * Replaces `tui/approval.ts`'s `createTuiApprovalBus`, which wrote the
 * approval prompt directly to `process.stdout` and read `process.stdin`
 * raw. Inside Ink that approach has two problems:
 *   1. Ink's differential renderer overdraws stdout writes — the user
 *      never sees the "Approve X? [y/n/a/d]" line.
 *   2. Stdin raw-mode handoff between Ink (owns it for `useInput`) and
 *      the approval reader hangs on Windows console; on Linux it kind
 *      of works but is fragile.
 *
 * This bus is purely in-memory: callers `await bus.request({...})` and
 * the React tree subscribes via `bus.subscribe()` to render an
 * `<ApprovalPrompt>` component. The user's keypress goes through
 * `useInput` (no raw-mode contention); the component calls
 * `bus.resolve(id, decision)` to settle the awaited promise.
 *
 * Session semantics: `approve_once` grants one call only and NEVER adds
 * the tool to the session allowlist; `approve_session` adds it for the
 * in-memory session only; `deny_once` denies one call; `deny_always`
 * denies the tool for the session. Requests time out to deny.
 *
 * Optional quorum-backed approvals (`opts.approvals`): the prompt creates
 * a canonical `tool_action` approval record bound to the exact tool/args
 * and settles only from the persisted record. A keypress can then only
 * deny; it can never approve, even for a single-approver record. See
 * `tui/approval-quorum.ts` for the state machine and fail-closed rules.
 */

import type { ApprovalBus, ApprovalDecision } from '../../kernel/types.js';
import { isApprovalGrant } from '../../kernel/types.js';
import type { ApprovalRequest } from './components/ApprovalPrompt.js';
import type { NotificationSound } from '../notification-sound.js';
import {
  openQuorumApproval,
  type TuiQuorumApprovalsOptions,
  type TuiQuorumProgress,
} from '../approval-quorum.js';

type Listener = (req: ApprovalRequest | null) => void;

/**
 * Pure request transformation used by the prompt: replace the opening quorum
 * snapshot with the latest observed one without touching anything else.
 * Exported so the state contract is testable without rendering Ink.
 */
export function withQuorumProgress(
  req: ApprovalRequest,
  progress: TuiQuorumProgress | null,
): ApprovalRequest {
  const base: ApprovalRequest = {
    ...req,
    ...(progress ? { approvalId: progress.approvalId, approvalMode: 'record' as const } : {}),
  };
  if (!progress) return base;
  if (!progress.quorum) {
    const { quorum: _opening, ...rest } = base;
    return rest;
  }
  return {
    ...base,
    quorum: {
      required: progress.quorum.required,
      met: progress.quorum.met,
      approvers: [...progress.quorum.approvers],
    },
  };
}

export interface InkApprovalBusOptions {
  /** Bounded wait for a UI decision; resolves deny on timeout. */
  timeoutMs?: number;
  /** Optional sound alerts fired when a prompt appears and is answered. */
  sound?: NotificationSound;
  /**
   * Quorum-backed approvals. When set, every prompt is backed by a
   * persisted canonical approval record and the keypress can only deny.
   */
  approvals?: TuiQuorumApprovalsOptions;
}

export interface InkApprovalBus extends ApprovalBus {
  /** Subscribe to incoming requests. Returns an unsubscribe fn. */
  subscribe(listener: Listener): () => void;
  /** Resolve a pending request from the UI side. */
  resolve(id: string, decision: ApprovalDecision): void;
  /** Add a tool name to the session allowlist. */
  alwaysApprove(toolName: string): void;
  /** Mark deny-all so future requests resolve as deny without prompting. */
  denyAll(): void;
  /** Toggle global auto-approve on (true) or off (false) for mid-turn YOLO. */
  setApproveAll(enabled: boolean): void;
}

export function createInkApprovalBus(
  autoApprove: Set<string> = new Set(),
  opts: InkApprovalBusOptions = {},
): InkApprovalBus {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const sound = opts.sound;
  const approvals = opts.approvals;
  const resolvers = new Map<string, (d: ApprovalDecision) => void>();
  const listeners = new Set<Listener>();
  let denied = false;
  let approveAll = false;

  const emit = (req: ApprovalRequest | null): void => {
    for (const l of listeners) l(req);
  };

  const settle = (id: string, req: ApprovalRequest, decision: ApprovalDecision): void => {
    if (decision === 'approve_session') {
      // Session-only allowlist; never persisted.
      autoApprove.add(req.tool);
    } else if (decision === 'deny_always') {
      denied = true;
    }
    // approve_once / approve / deny_once / deny have no sticky side effect.
  };

  const notify = (decision: ApprovalDecision): void => {
    sound?.notify(isApprovalGrant(decision) ? 'approval_granted' : 'approval_denied');
  };

  /**
   * Historic single-approver path: the keypress itself is the decision.
   * Unchanged when no approvals configuration is present.
   */
  const requestWithKeypress = (req: ApprovalRequest): Promise<ApprovalDecision> =>
    new Promise<ApprovalDecision>((resolvePromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (decision: ApprovalDecision): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolvers.delete(req.id);
        settle(req.id, req, decision);
        notify(decision);
        resolvePromise(decision);
      };
      resolvers.set(req.id, (decision) => {
        emit(null);
        finish(decision);
      });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolvers.delete(req.id);
          emit(null);
          resolvePromise('deny');
        }, timeoutMs);
      }
      sound?.notify('approval_requested');
      emit(req);
    });

  /**
   * Quorum-backed path: the persisted record is the only approval source.
   * A keypress deny settles immediately (deny is always safe); an approve
   * keypress is ignored while the durable wait continues.
   */
  const requestWithApprovals = async (
    req: ApprovalRequest,
    approvalsConfig: TuiQuorumApprovalsOptions,
  ): Promise<ApprovalDecision> => {
    const opened = await openQuorumApproval(req.tool, req.input, {
      ...approvalsConfig,
      ...(req.signal ? { signal: req.signal } : {}),
    });
    if (!opened.ok) {
      sound?.notify('approval_denied');
      return 'deny';
    }
    const session = opened.session;
    if (session.record.status !== 'pending') {
      const outcome = await session.wait();
      sound?.notify(outcome.allowed ? 'approval_granted' : 'approval_denied');
      return outcome.allowed ? 'approve_once' : 'deny';
    }
    const initialQuorum = session.quorum();
    return new Promise<ApprovalDecision>((resolvePromise) => {
      let settled = false;
      let stopProgress: (() => void) | null = null;
      const finish = (decision: ApprovalDecision): void => {
        if (settled) return;
        settled = true;
        stopProgress?.();
        stopProgress = null;
        resolvers.delete(req.id);
        emit(null);
        notify(decision);
        resolvePromise(decision);
      };
      resolvers.set(req.id, (decision) => {
        if (isApprovalGrant(decision)) {
          // The keypress can never approve a persisted record: keep waiting.
          return;
        }
        if (decision === 'deny_always') denied = true;
        void session.deny(
          decision === 'deny_always'
            ? 'denied from TUI prompt (deny all)'
            : 'denied from TUI prompt',
        );
        finish(decision);
      });
      sound?.notify('approval_requested');
      emit({
        ...req,
        approvalId: session.approvalId,
        approvalMode: 'record',
        ...(initialQuorum ? { quorum: initialQuorum } : {}),
      });
      // Display-only live progress: re-render the prompt as approvers vote.
      // `wait()` below remains the only thing that can settle an approval.
      stopProgress = session.subscribe((progress) => {
        if (settled) return;
        emit(withQuorumProgress({ ...req, approvalId: session.approvalId, approvalMode: 'record' }, progress));
      });
      void session.wait().then((outcome) => {
        finish(outcome.allowed ? 'approve_once' : 'deny');
      }).catch(() => {
        finish('deny');
      });
    });
  };

  return {
    requiresApproval(toolName: string): boolean {
      // Deny-all always wins, even over a later approve-all/YOLO toggle.
      // Return true so the kernel calls request(), which returns 'deny'.
      // Returning false would skip the approval gate entirely and let the
      // tool execute unconditionally.
      if (denied) return true;
      // When approveAll is set, skip approval gate entirely.
      if (approveAll) return false;
      return !autoApprove.has(toolName);
    },

    canPrompt(): boolean {
      return listeners.size > 0;
    },

    async request(req): Promise<ApprovalDecision> {
      // Honor deny-all without prompting (deny wins over approve-all).
      if (denied) return 'deny';
      // Honor approve-all without prompting (mid-turn YOLO toggle).
      if (approveAll) return 'approve';
      // Defensive: if the tool was added to the session allowlist between
      // requiresApproval and request, approve.
      if (autoApprove.has(req.tool)) return 'approve';
      if (approvals) return requestWithApprovals(req, approvals);
      return requestWithKeypress(req);
    },

    subscribe(listener: Listener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    resolve(id: string, decision: ApprovalDecision): void {
      const resolver = resolvers.get(id);
      if (!resolver) return;
      resolver(decision);
    },

    alwaysApprove(toolName: string): void {
      autoApprove.add(toolName);
    },

    setApproveAll(enabled: boolean): void {
      approveAll = enabled;
    },

    denyAll(): void {
      denied = true;
      // Settle any pending requests as 'deny'.
      for (const [id, resolver] of [...resolvers]) {
        resolvers.delete(id);
        resolver('deny');
      }
      emit(null);
    },
  };
}
