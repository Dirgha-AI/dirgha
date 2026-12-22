/**
 * Shared types for the mobile approval round-trip.
 *
 * Everything the round-trip needs from the platform is an injectable
 * interface here: the approval API, the session boundary, the SSE ack waiter
 * and the offline outbox. The default wiring in the app uses real
 * implementations; tests use fakes; a build without a capability (for example
 * biometrics) gets an honest unavailable adapter instead of a fake prompt.
 */

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "refused"
  | "expired"
  | "cancelled";

/** What the person chooses. The API's wire word for deny is "refuse". */
export type ApprovalDecision = "approve" | "deny";

/**
 * One recorded quorum vote, as the canonical record exposes it. Only fields
 * the server actually sent are populated; nothing is derived.
 */
export interface ApprovalVoteSummary {
  approverId?: string;
  decision: ApprovalDecision;
  decidedAt?: string;
  reason?: string | null;
}

export interface ApprovalSummary {
  id: string;
  runId?: string;
  workspaceId?: string;
  tool: string;
  action: string;
  target: string;
  /** Short human summary shown in the sheet; never a raw prompt or diff. */
  summary?: string;
  status: ApprovalStatus;
  requestedAt: string;
  expiresAt: string;
  /** Server-side version or action hash the decision is bound to. */
  version?: string;
  decidedAt?: string | null;
  decidedBy?: string | null;
  /** m-of-n policy when the record carries one; absent on the single path. */
  quorum?: { m: number; n: number } | null;
  /** Recorded votes, oldest first; absent when the server did not send them. */
  votes?: readonly ApprovalVoteSummary[];
}

export function decidedStatus(decision: ApprovalDecision): ApprovalStatus {
  return decision === "approve" ? "approved" : "refused";
}

export interface DecideRequest {
  approvalId: string;
  decision: ApprovalDecision;
  /** Stable across retries, double taps and outbox replay of one decision. */
  idempotencyKey: string;
  /** Bound to the approval the person actually saw (409 when it changed). */
  baseVersion?: string;
  note?: string;
}

export type GetApiResult =
  | { kind: "ok"; approval: ApprovalSummary }
  | { kind: "unauthorized"; message?: string }
  | { kind: "not_found"; message?: string }
  | { kind: "offline"; message?: string }
  | { kind: "error"; status: number; retryable: boolean; message?: string };

export type DecideApiResult =
  | { kind: "ok"; approval: ApprovalSummary }
  | { kind: "unauthorized"; message?: string }
  | { kind: "conflict"; approval?: ApprovalSummary; message?: string }
  | { kind: "expired"; approval?: ApprovalSummary; message?: string }
  | { kind: "not_found"; message?: string }
  | { kind: "offline"; message?: string }
  | { kind: "error"; status: number; retryable: boolean; message?: string };

/**
 * Boundary over the control-plane approval endpoints. Implementations own
 * transport (fetch, CSRF header, cookies); the round-trip owns the state
 * machine, idempotency key reuse and conflict/expiry handling.
 */
export interface ApprovalApi {
  get(approvalId: string): Promise<GetApiResult>;
  decide(request: DecideRequest): Promise<DecideApiResult>;
}

/** 401 recovery: the app asks the person to sign in again, then retries. */
export interface SessionBoundary {
  reauthenticate(): Promise<boolean>;
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

export type IdFactory = () => string;

export const defaultIdFactory: IdFactory = () => globalThis.crypto.randomUUID();

/** Structured, content-free logging: ids and outcomes only, never prompts. */
export type ApprovalLogger = (event: string, fields: Record<string, unknown>) => void;
