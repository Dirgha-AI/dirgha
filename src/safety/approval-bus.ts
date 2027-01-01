/**
 * Approval bus. Pluggable subscribers receive ApprovalRequests; the
 * first subscriber whose response is non-undefined wins. When no
 * subscriber responds, the bus defaults to deny (safe default).
 *
 * Session semantics:
 *   - `approve_once` grants exactly one call and is never cached.
 *   - `approve_session` adds the tool to the in-memory session allow set.
 *   - `deny_once` denies one call only.
 *   - `deny_always` adds the tool to the session deny set; deny wins over
 *     any later session allow.
 *   - timeout / thrown subscriber / unrecognised response resolves deny.
 * Nothing is persisted to disk.
 */

import type { ApprovalBus, ApprovalDecision } from '../kernel/types.js';

export interface ApprovalRequest {
  id: string;
  tool: string;
  summary: string;
  diff?: string;
  reason?: string;
}

export type ApprovalResponse = ApprovalDecision;

export type ApprovalSubscriber = (req: ApprovalRequest) => Promise<ApprovalResponse | undefined>;

export interface ConfigurableApprovalBus extends ApprovalBus {
  subscribe(subscriber: ApprovalSubscriber): () => void;
  setRequiresApprovalPredicate(fn: (toolName: string, input: unknown) => boolean): void;
  allowToolAlways(toolName: string): void;
  denyToolAlways(toolName: string): void;
}

const VALID_RESPONSES = new Set<string>([
  'approve',
  'deny',
  'approve_once',
  'approve_session',
  'deny_once',
  'deny_always',
]);

export function createApprovalBus(options: { alwaysApprove?: string[]; requestTimeoutMs?: number } = {}): ConfigurableApprovalBus {
  const { alwaysApprove = [], requestTimeoutMs = 60000 } = options;
  const subscribers = new Set<ApprovalSubscriber>();
  const approve = new Set(alwaysApprove);
  const deny = new Set<string>();
  let requiresApproval = (toolName: string, _input: unknown): boolean => !approve.has(toolName) && !deny.has(toolName);

  const bus: ConfigurableApprovalBus = {
    requiresApproval(toolName, _input): boolean {
      // Deny always wins over any session allow or predicate.
      if (deny.has(toolName)) return true;
      if (approve.has(toolName)) return false;
      return requiresApproval(toolName, _input);
    },
    canPrompt() {
      return subscribers.size > 0;
    },
    async request(req) {
      if (deny.has(req.tool)) return 'deny_always';
      if (approve.has(req.tool)) return 'approve';

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<ApprovalResponse>((resolve) => {
        timer = setTimeout(() => resolve('deny'), requestTimeoutMs);
      });

      const subscriberLoop = async (): Promise<ApprovalResponse> => {
        for (const sub of subscribers) {
          let response: ApprovalResponse | undefined;
          try {
            response = await sub(req);
          } catch {
            return 'deny';
          }
          if (response === undefined) continue;
          if (!VALID_RESPONSES.has(response)) return 'deny';
          if (response === 'deny_always') deny.add(req.tool);
          // approve_once / approve / deny / deny_once are one-shot only.
          if (response === 'approve_session') {
            if (!deny.has(req.tool)) approve.add(req.tool);
          }
          return response;
        }
        return 'deny';
      };

      try {
        return await Promise.race([subscriberLoop(), timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => { subscribers.delete(subscriber); };
    },
    setRequiresApprovalPredicate(fn) { requiresApproval = fn; },
    // Deny wins over any later session allow: allowToolAlways never
    // clears a session deny.
    allowToolAlways(toolName) { approve.add(toolName); },
    denyToolAlways(toolName) { deny.add(toolName); approve.delete(toolName); },
  };

  return bus;
}
