/**
 * Ink-native approval bus.
 *
 * Replaces `tui/approval.ts`'s `createTuiApprovalBus`, which wrote the
 * approval prompt directly to `process.stdout` and read `process.stdin`
 * raw. Inside Ink that approach has two problems:
 *   1. Ink's differential renderer overdraws stdout writes — the user
 *      never sees the "Approve X? [y/n/a/d]" line.
 *   2. Stdin raw-mode handoff between Ink (owns it for `useInput`) and
 *      the approval reader hangs on Windows console; on Linux it sort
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
 */

import type { ApprovalBus, ApprovalDecision } from '../../kernel/types.js';
import type { ApprovalRequest } from './components/ApprovalPrompt.js';
import type { NotificationSound } from '../notification-sound.js';

type Listener = (req: ApprovalRequest | null) => void;

export interface InkApprovalBusOptions {
  /** Bounded wait for a UI decision; resolves deny on timeout. */
  timeoutMs?: number;
  /** Optional sound alerts fired when a prompt appears and is answered. */
  sound?: NotificationSound;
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

    async request(req): Promise<ApprovalDecision> {
      // Honor deny-all without prompting (deny wins over approve-all).
      if (denied) return 'deny';
      // Honor approve-all without prompting (mid-turn YOLO toggle).
      if (approveAll) return 'approve';
      // Defensive: if the tool was added to the session allowlist between
      // requiresApproval and request, approve.
      if (autoApprove.has(req.tool)) return 'approve';

      return new Promise<ApprovalDecision>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (decision: ApprovalDecision): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolvers.delete(req.id);
          settle(req.id, req, decision);
          sound?.notify(
            decision === 'approve' ||
              decision === 'approve_once' ||
              decision === 'approve_session'
              ? 'approval_granted'
              : 'approval_denied',
          );
          resolve(decision);
        };
        resolvers.set(req.id, finish);
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolvers.delete(req.id);
            emit(null);
            resolve('deny');
          }, timeoutMs);
        }
        sound?.notify('approval_requested');
        emit(req);
      });
    },

    subscribe(listener: Listener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    resolve(id: string, decision: ApprovalDecision): void {
      const resolver = resolvers.get(id);
      if (!resolver) return;
      resolvers.delete(id);
      // Clear the "active request" notification first so the UI can
      // unmount the prompt before firing the next one (if any).
      emit(null);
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