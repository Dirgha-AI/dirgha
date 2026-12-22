/**
 * Approval decision round-trip: step-up, idempotent decide, ack, rollback.
 *
 * One decision attempt owns one idempotency key. The key survives retries,
 * double taps (which are dropped while a request is in flight), 401 re-auth,
 * ack timeouts and offline queueing, so every replay of the same intent is
 * deduplicated by the server.
 *
 * The visible state is optimistic but honest: a tap moves the sheet to
 * "submitting", the server response to "awaiting ack", and only the SSE
 * `approval.decided` event to "acked" (the agent continues). A failed send or
 * an unconfirmed ack rolls the sheet back to pending with a retry message; a
 * 409 refreshes the approval instead of pretending the decision applied.
 */

import type { StepUpBoundary, StepUpFailure } from "./biometrics.ts";
import type { ApprovalOutbox, DrainReport } from "./outbox.ts";
import type { AckOutcome, AckWaiter } from "./sse.ts";
import type {
  ApprovalApi,
  ApprovalDecision,
  ApprovalLogger,
  ApprovalStatus,
  ApprovalSummary,
  Clock,
  DecideApiResult,
  DecideRequest,
  IdFactory,
  SessionBoundary,
} from "./types.ts";
import { decidedStatus, defaultIdFactory, systemClock } from "./types.ts";

export type ApprovalPhase =
  | "pending"
  | "step_up"
  | "submitting"
  | "awaiting_ack"
  | "acked"
  | "queued"
  | "conflict"
  | "expired"
  | "cancelled"
  | "unauthorized"
  | "failed";

export interface ApprovalState {
  approval: ApprovalSummary;
  phase: ApprovalPhase;
  decision?: ApprovalDecision;
  /** The decision shown while the server/ack has not confirmed it yet. */
  optimistic?: ApprovalDecision;
  idempotencyKey?: string;
  message?: string;
  error?: string;
  updatedAt: number;
}

export type DecideOutcome =
  | { kind: "acked"; approval: ApprovalSummary }
  | { kind: "awaiting_ack"; approval: ApprovalSummary }
  | { kind: "already_decided"; approval: ApprovalSummary }
  | { kind: "expired"; approval: ApprovalSummary }
  | { kind: "unauthorized" }
  | { kind: "step_up_required"; reason: StepUpFailure }
  | { kind: "queued"; itemId: string }
  | { kind: "failed"; retryable: boolean; message: string }
  | { kind: "in_flight" };

export interface ApprovalRoundTripOptions {
  api: ApprovalApi;
  session: SessionBoundary;
  stepUp: StepUpBoundary;
  acks: AckWaiter;
  outbox: ApprovalOutbox;
  clock?: Clock;
  ids?: IdFactory;
  logger?: ApprovalLogger;
  /** How long to wait for the SSE ack before refreshing the approval. */
  ackTimeoutMs?: number;
}

/** A withdrawn record is terminal: nothing can be decided on it any more. */
const CANCELLED_MESSAGE = "This approval was cancelled. Nothing was decided.";

export function phaseForStatus(status: ApprovalStatus): ApprovalPhase {
  switch (status) {
    case "pending":
      return "pending";
    case "approved":
    case "refused":
      return "acked";
    case "expired":
      return "expired";
    case "cancelled":
      return "cancelled";
  }
}

/** The one honest sentence for a state the record already reached. */
function terminalMessage(status: ApprovalStatus): string {
  switch (status) {
    case "pending":
      return "This approval is still pending. Retry.";
    case "approved":
      return "Approved. The agent is continuing.";
    case "refused":
      return "Denied. The agent was told.";
    case "expired":
      return "This approval expired.";
    case "cancelled":
      return CANCELLED_MESSAGE;
  }
}

function mapKey(approvalId: string, decision: ApprovalDecision): string {
  return `${approvalId}:${decision}`;
}

export class ApprovalRoundTrip {
  private readonly api: ApprovalApi;
  private readonly session: SessionBoundary;
  private readonly stepUp: StepUpBoundary;
  private readonly acks: AckWaiter;
  private readonly outbox: ApprovalOutbox;
  private readonly clock: Clock;
  private readonly ids: IdFactory;
  private readonly logger: ApprovalLogger | undefined;
  private readonly ackTimeoutMs: number | undefined;
  private readonly listeners = new Set<(state: ApprovalState) => void>();
  private readonly inFlight = new Set<string>();
  private readonly keys = new Map<string, string>();
  private state: ApprovalState | undefined;

  constructor(options: ApprovalRoundTripOptions) {
    this.api = options.api;
    this.session = options.session;
    this.stepUp = options.stepUp;
    this.acks = options.acks;
    this.outbox = options.outbox;
    this.clock = options.clock ?? systemClock;
    this.ids = options.ids ?? defaultIdFactory;
    this.logger = options.logger;
    this.ackTimeoutMs = options.ackTimeoutMs;
  }

  open(approval: ApprovalSummary): ApprovalState {
    const state: ApprovalState = {
      approval,
      phase: phaseForStatus(approval.status),
      updatedAt: this.clock.now(),
    };
    this.state = state;
    this.emit();
    return state;
  }

  view(): ApprovalState | undefined {
    return this.state;
  }

  subscribe(listener: (state: ApprovalState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async decide(decision: ApprovalDecision, options: { note?: string } = {}): Promise<DecideOutcome> {
    const current = this.state;
    if (!current) {
      return { kind: "failed", retryable: false, message: "No approval is open" };
    }
    const approval = current.approval;

    if (this.inFlight.has(approval.id)) {
      this.logger?.("approval_decide_double_tap", { approvalId: approval.id, decision });
      return { kind: "in_flight" };
    }
    if (approval.status !== "pending") {
      this.setState({
        phase: phaseForStatus(approval.status),
        ...(approval.status === "cancelled" ? { message: CANCELLED_MESSAGE } : {}),
      });
      return { kind: "already_decided", approval };
    }
    if (this.isExpired(approval)) {
      const expired: ApprovalSummary = { ...approval, status: "expired" };
      this.setState({ approval: expired, phase: "expired", message: "This approval expired." });
      return { kind: "expired", approval: expired };
    }

    this.inFlight.add(approval.id);
    try {
      return await this.run(approval, decision, options.note);
    } finally {
      this.inFlight.delete(approval.id);
    }
  }

  /**
   * Replay queued decisions. The open approval's sheet follows a successful
   * replay through to its SSE ack, without blocking the drain.
   */
  async drainOutbox(): Promise<DrainReport> {
    const replayed = new Map<string, ApprovalSummary>();
    const report = await this.outbox.drain(async (item) => {
      const result = await this.send({ approvalId: item.approvalId }, item.decision, item.idempotencyKey);
      if (result.kind === "ok") {
        if (result.approval.status === "cancelled") {
          // Withdrawn while the item sat in the outbox: show the terminal state
          // instead of pretending the queued decision applied.
          if (this.state?.approval.id === item.approvalId) {
            this.setState({
              approval: result.approval,
              phase: "cancelled",
              message: CANCELLED_MESSAGE,
            });
          }
        } else {
          replayed.set(item.approvalId, result.approval);
        }
      }
      return result;
    }, this.clock.now());

    const current = this.state?.approval.id;
    const approval = current === undefined ? undefined : replayed.get(current);
    if (approval) {
      this.setState({
        approval,
        phase: "awaiting_ack",
        message: "Queued decision sent. Waiting for the agent…",
      });
      void this.acks
        .wait(approval.id, this.ackOptions())
        .then((ack) => this.applyLateAck(approval, ack));
    }
    return report;
  }

  private applyLateAck(approval: ApprovalSummary, ack: AckOutcome): void {
    if (this.state?.approval.id !== approval.id) return;
    if (ack.kind === "acked") {
      const status = ack.status;
      this.setState({
        approval: { ...approval, status },
        phase: phaseForStatus(status),
        message: terminalMessage(status),
      });
    } else if (ack.kind === "expired") {
      this.setState({
        approval: { ...approval, status: "expired" },
        phase: "expired",
        message: "This approval expired.",
      });
    }
  }

  private async run(
    approval: ApprovalSummary,
    decision: ApprovalDecision,
    note: string | undefined,
  ): Promise<DecideOutcome> {
    if (decision === "approve") {
      this.setState({ phase: "step_up", decision, message: "Confirm with device verification." });
      const result = await this.stepUp.require({
        approvalId: approval.id,
        reason: `Approve ${approval.action} on ${approval.target}`,
      });
      if (!result.ok) {
        const reason = result.reason ?? "failed";
        this.setState({
          phase: "pending",
          decision: undefined,
          error: `step_up_${reason}`,
          message: stepUpMessage(reason),
        });
        return { kind: "step_up_required", reason };
      }
      // The prompt can take a while; re-check the window before sending.
      if (this.isExpired(approval)) {
        const expired: ApprovalSummary = { ...approval, status: "expired" };
        this.setState({ approval: expired, phase: "expired", message: "This approval expired." });
        return { kind: "expired", approval: expired };
      }
    }

    const queued = await this.outbox.find(approval.id, decision);
    const idempotencyKey = queued?.idempotencyKey ?? this.keyFor(approval.id, decision);
    this.keys.set(mapKey(approval.id, decision), idempotencyKey);

    this.setState({
      phase: "submitting",
      decision,
      optimistic: decision,
      idempotencyKey,
      error: undefined,
      message: decision === "approve" ? "Approving…" : "Denying…",
    });

    let result = await this.send(
      { approvalId: approval.id, version: approval.version },
      decision,
      idempotencyKey,
      note,
    );

    if (result.kind === "unauthorized") {
      this.setState({ phase: "submitting", message: "Signing in again…" });
      const reauthorized = await this.session.reauthenticate();
      if (!reauthorized) {
        this.setState({ phase: "unauthorized", message: "Sign in again to decide this approval." });
        return { kind: "unauthorized" };
      }
      result = await this.send(
        { approvalId: approval.id, version: approval.version },
        decision,
        idempotencyKey,
        note,
      );
      if (result.kind === "unauthorized") {
        this.setState({ phase: "unauthorized", message: "Sign in again to decide this approval." });
        return { kind: "unauthorized" };
      }
    }

    switch (result.kind) {
      case "ok":
        return this.awaitAck(result.approval, decision);
      case "conflict":
        return this.onConflict(approval, result.approval, result.message);
      case "expired": {
        const expired: ApprovalSummary = result.approval ?? { ...approval, status: "expired" };
        this.setState({ approval: expired, phase: "expired", message: "This approval expired before it was decided." });
        this.keys.delete(mapKey(approval.id, decision));
        return { kind: "expired", approval: expired };
      }
      case "not_found":
        this.setState({ phase: "failed", error: "not_found", message: "This approval no longer exists." });
        return { kind: "failed", retryable: false, message: "not_found" };
      case "offline":
        return this.queue(approval, decision, idempotencyKey);
      case "error": {
        const message = result.message ?? `Request failed with ${result.status}`;
        if (result.retryable) {
          // Roll back the optimistic state but keep the key for the retry.
          this.setState({
            phase: "pending",
            decision: undefined,
            optimistic: undefined,
            error: message,
            message: "Could not send the decision. Retry.",
          });
          return { kind: "failed", retryable: true, message };
        }
        this.setState({ phase: "failed", error: message, message: "The decision was rejected." });
        return { kind: "failed", retryable: false, message };
      }
    }
  }

  private async awaitAck(approval: ApprovalSummary, decision: ApprovalDecision): Promise<DecideOutcome> {
    // A withdrawn record is terminal: waiting for an ack that will never come
    // would leave the sheet retrying forever.
    if (approval.status === "cancelled") {
      this.keys.delete(mapKey(approval.id, decision));
      this.setState({ approval, phase: "cancelled", message: CANCELLED_MESSAGE });
      return { kind: "already_decided", approval };
    }
    this.setState({
      approval,
      phase: "awaiting_ack",
      optimistic: decision,
      message: "Sent. Waiting for the agent to acknowledge…",
    });

    const ack = await this.acks.wait(approval.id, this.ackOptions());

    if (ack.kind === "timeout") {
      const refreshed = await this.refresh(approval.id);
      if (refreshed && refreshed.status !== "pending") {
        this.keys.delete(mapKey(approval.id, decision));
        return this.finishFromStatus(refreshed);
      }
      this.setState({
        phase: "pending",
        decision: undefined,
        optimistic: undefined,
        error: "ack_timeout",
        message: "The decision was sent but not confirmed. Retry.",
      });
      this.logger?.("approval_ack_timeout", { approvalId: approval.id, decision });
      return { kind: "failed", retryable: true, message: "ack_timeout" };
    }

    if (ack.kind === "expired") {
      const expired = (await this.refresh(approval.id)) ?? { ...approval, status: "expired" as const };
      this.setState({ approval: expired, phase: "expired", message: "This approval expired." });
      this.keys.delete(mapKey(approval.id, decision));
      return { kind: "expired", approval: expired };
    }

    const expected = decidedStatus(decision);
    this.keys.delete(mapKey(approval.id, decision));

    if (ack.status === expected) {
      const fresh: ApprovalSummary = { ...approval, status: expected };
      this.setState({
        approval: fresh,
        phase: "acked",
        message: decision === "approve" ? "Approved. The agent is continuing." : "Denied. The agent was told.",
      });
      return { kind: "acked", approval: fresh };
    }

    // Somebody else decided first (or the event disagrees with us): refresh.
    const fresh = (await this.refresh(approval.id)) ?? { ...approval, status: ack.status };
    const terminal = fresh.status === "expired" || fresh.status === "cancelled";
    this.setState({
      approval: fresh,
      phase: terminal ? phaseForStatus(fresh.status) : "conflict",
      message: terminal ? terminalMessage(fresh.status) : `This approval was already ${fresh.status}.`,
    });
    return { kind: "already_decided", approval: fresh };
  }

  private finishFromStatus(approval: ApprovalSummary): DecideOutcome {
    if (approval.status === "expired") {
      this.setState({ approval, phase: "expired", message: "This approval expired." });
      return { kind: "expired", approval };
    }
    if (approval.status === "cancelled") {
      this.setState({ approval, phase: "cancelled", message: CANCELLED_MESSAGE });
      return { kind: "already_decided", approval };
    }
    this.setState({
      approval,
      phase: "acked",
      message: terminalMessage(approval.status),
    });
    return { kind: "acked", approval };
  }

  private async onConflict(
    approval: ApprovalSummary,
    fromApi: ApprovalSummary | undefined,
    message: string | undefined,
  ): Promise<DecideOutcome> {
    const fresh = fromApi ?? (await this.refresh(approval.id));
    if (!fresh) {
      this.setState({
        phase: "conflict",
        message: message ?? "This approval changed elsewhere. Refresh to see the latest state.",
      });
      return { kind: "failed", retryable: true, message: "conflict_without_state" };
    }
    if (fresh.status === "pending") {
      this.setState({ approval: fresh, phase: "conflict", message: message ?? "This approval changed elsewhere." });
      return { kind: "failed", retryable: true, message: "conflict_still_pending" };
    }
    this.setState({
      approval: fresh,
      phase: phaseForStatus(fresh.status),
      message:
        message ??
        (fresh.status === "cancelled"
          ? CANCELLED_MESSAGE
          : `This approval was already ${fresh.status}.`),
    });
    return { kind: "already_decided", approval: fresh };
  }

  private async queue(
    approval: ApprovalSummary,
    decision: ApprovalDecision,
    idempotencyKey: string,
  ): Promise<DecideOutcome> {
    const expiresAt = Date.parse(approval.expiresAt);
    const item = await this.outbox.enqueue({
      approvalId: approval.id,
      decision,
      idempotencyKey,
      expiresAt: Number.isNaN(expiresAt) ? this.clock.now() : expiresAt,
      now: this.clock.now(),
    });
    this.setState({
      phase: "queued",
      optimistic: decision,
      message: "You are offline. The decision is queued and will send when you reconnect.",
    });
    this.logger?.("approval_queued", { approvalId: approval.id, decision });
    return { kind: "queued", itemId: item.id };
  }

  private async send(
    approval: { approvalId: string; version?: string },
    decision: ApprovalDecision,
    idempotencyKey: string,
    note?: string,
  ): Promise<DecideApiResult> {
    const request: DecideRequest = {
      approvalId: approval.approvalId,
      decision,
      idempotencyKey,
    };
    if (approval.version !== undefined) request.baseVersion = approval.version;
    if (note !== undefined) request.note = note;

    try {
      const result = await this.api.decide(request);
      this.logger?.("approval_decide", {
        approvalId: approval.approvalId,
        decision,
        outcome: result.kind,
        status: result.kind === "error" ? result.status : undefined,
      });
      return result;
    } catch {
      this.logger?.("approval_decide", { approvalId: approval.approvalId, decision, outcome: "transport_error" });
      return { kind: "offline", message: "network error" };
    }
  }

  private async refresh(approvalId: string): Promise<ApprovalSummary | undefined> {
    try {
      const result = await this.api.get(approvalId);
      if (result.kind === "ok") return result.approval;
    } catch {
      // Best effort: the caller keeps the state it already has.
    }
    return undefined;
  }

  private keyFor(approvalId: string, decision: ApprovalDecision): string {
    const key = mapKey(approvalId, decision);
    const existing = this.keys.get(key);
    if (existing) return existing;
    const created = this.ids();
    this.keys.set(key, created);
    return created;
  }

  private ackOptions(): { timeoutMs?: number } {
    return this.ackTimeoutMs === undefined ? {} : { timeoutMs: this.ackTimeoutMs };
  }

  private isExpired(approval: ApprovalSummary): boolean {
    const expiresAt = Date.parse(approval.expiresAt);
    return Number.isNaN(expiresAt) || expiresAt <= this.clock.now();
  }

  private setState(patch: Partial<ApprovalState>): void {
    if (!this.state) return;
    this.state = { ...this.state, ...patch, updatedAt: this.clock.now() };
    this.emit();
  }

  private emit(): void {
    if (!this.state) return;
    for (const listener of [...this.listeners]) listener(this.state);
  }
}

function stepUpMessage(reason: StepUpFailure): string {
  switch (reason) {
    case "unavailable":
      return "Device verification is unavailable, so approving is disabled. You can still deny.";
    case "not_enrolled":
      return "No biometric is enrolled on this device, so approving is disabled. You can still deny.";
    case "locked_out":
      return "Biometrics are locked out. Unlock the device and try again, or deny.";
    case "denied":
      return "Device verification is turned off for this app, so approving is disabled.";
    case "cancelled":
      return "Verification was cancelled. Nothing was sent.";
    case "failed":
      return "Verification failed. Nothing was sent.";
    case "error":
      return "Verification could not run. Nothing was sent.";
  }
}
