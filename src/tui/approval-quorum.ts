/**
 * Quorum-backed approval sessions for interactive prompts (UN4).
 *
 * The interactive TUI prompt is one human at one terminal. A keypress there is
 * a refusal or a request for more information, never an approval: when an
 * approvals configuration is present, the only source of an approval is a
 * persisted canonical `tool_action` record that reaches the terminal
 * `approved` state with verified quorum votes. This module owns that session:
 *
 *   open      create (or resume) a record bound to the exact tool/args by an
 *             RFC 8785 JCS digest and the exact S2 action hash;
 *   wait      durable wait over the store, then re-read the record and verify
 *             the binding and the quorum independently of the waiter;
 *   deny      cast a local deny (best effort) and abort the wait.
 *
 * Fail closed: invalid quorum, missing verifier, missing tool input, a request
 * failure, a binding mismatch, timeout, abort, deny, expiry, cancellation or an
 * unverified quorum all end as "not allowed". The waiter's return value is
 * never proof of approval.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  approvalQuorumState,
  redactSecrets,
  validateQuorumConfig,
  type ApprovalQuorumConfig,
  type ApprovalQuorumState,
  type ApprovalRecord,
  type ApprovalRequesterKind,
  type ApprovalRiskLevel,
  type DecideApprovalInput,
  type DecisionResult,
  type QuorumVerifier,
  type RequestApprovalInput,
} from "../approvals/model.js";
import { createDurableApprovalWaiter, type ApprovalWaiter } from "../approvals/wait.js";
import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";

/** Store capability the quorum-backed prompt needs. */
export interface TuiApprovalStore {
  request(input: RequestApprovalInput): Promise<ApprovalRecord>;
  get(id: string): Promise<ApprovalRecord | null>;
  decide?(id: string, input: DecideApprovalInput): Promise<DecisionResult>;
}

export interface TuiQuorumApprovalsOptions {
  store: TuiApprovalStore;
  /** m-of-n policy stored on the request. Absent keeps the single-approver record path. */
  quorum?: ApprovalQuorumConfig | null;
  /**
   * Re-verifies persisted votes before an approval is accepted. Required when
   * a quorum is configured: without it the record could never be verified.
   */
  verifyQuorum?: QuorumVerifier;
  /** Injected waiter. Defaults to the durable polling waiter over `store`. */
  waiter?: ApprovalWaiter;
  /**
   * Upper bound for the wait. Defaults to the record's remaining approval
   * window (its TTL), so the record TTL is the single approval window.
   */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /**
   * How often a subscribed prompt re-reads the record to show quorum
   * progress. Defaults to `pollIntervalMs` when set, otherwise 1000 ms.
   * Progress observation is display-only: it never decides the approval.
   */
  progressIntervalMs?: number;
  /** Clock for the approval window and quorum verification; defaults to wall clock. */
  now?: () => Date;
  /** Reattach to an existing record (e.g. after a restart) instead of creating one. */
  approvalId?: string;
  workspaceId?: string;
  requester?: { id: string; kind?: ApprovalRequesterKind; label?: string };
  target?: string;
  riskLevel?: ApprovalRiskLevel;
  summary?: string;
  ttlSeconds?: number;
  /** Identity recorded on a local deny. Defaults to the OS user. */
  operator?: string;
  /** Aborts the wait; ends as `aborted` and fails closed. */
  signal?: AbortSignal;
  /**
   * Configuration error (invalid quorum spec, missing approver ring, ...).
   * Every request fails closed with this reason instead of falling back to
   * the weaker single-approver keypress path.
   */
  configError?: string;
}

export type TuiApprovalOutcomeStatus =
  | "approved"
  | "pending"
  | "denied"
  | "expired"
  | "cancelled"
  | "timeout"
  | "aborted"
  | "unverified"
  | "request_failed";

export interface TuiApprovalOutcome {
  allowed: boolean;
  status: TuiApprovalOutcomeStatus;
  reason: string;
  approvalId?: string;
  quorum?: ApprovalQuorumState | null;
}

/**
 * Display-only quorum progress: the last successfully observed record status
 * and derived vote counts. Never proof of approval.
 */
export interface TuiQuorumProgress {
  approvalId: string;
  status: ApprovalRecord["status"];
  quorum: ApprovalQuorumState | null;
}

export type TuiQuorumProgressListener = (progress: TuiQuorumProgress) => void;

export interface TuiQuorumApprovalSession {
  approvalId: string;
  /** The record as read when the session opened. */
  record: ApprovalRecord;
  /** Quorum progress from the opening read (never refreshed). */
  quorum(): ApprovalQuorumState | null;
  /**
   * Last observed progress. Starts from the opening read and advances while a
   * subscriber is attached; display only, never proof.
   */
  progress(): TuiQuorumProgress;
  /**
   * Observe live quorum progress. Re-reads the record on a bounded interval
   * while at least one listener is attached and stops on wait settlement,
   * `deny()`, `abort()`, a terminal record or a record that no longer binds
   * this action. Listener errors and transient store failures are swallowed;
   * this never throws and never decides the approval.
   */
  subscribe(listener: TuiQuorumProgressListener): () => void;
  /** Durable wait plus independent re-read/verification. Never throws. */
  wait(): Promise<TuiApprovalOutcome>;
  /** Cast a local deny (when the store supports it), then abort the wait. */
  deny(reason: string): Promise<void>;
  /** Abort the wait without casting a decision. */
  abort(): void;
}

export type OpenQuorumApprovalResult =
  | { ok: true; session: TuiQuorumApprovalSession }
  | { ok: false; outcome: TuiApprovalOutcome };

/**
 * Canonical action digest for an interactive tool call: SHA-256 over RFC 8785
 * JCS of `{ tool, args }`, the same payload shape the SDK gate digests.
 */
export function approvalBindingDigest(
  tool: string,
  args: Record<string, unknown>,
): string {
  return sha256Hex(canonicalizeJcs({ tool, args: args ?? {} }));
}

/** Normalise arbitrary tool input into the args object the digest binds. */
export function approvalArgs(input: unknown): Record<string, unknown> {
  if (input === null || input === undefined) return {};
  if (typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return { value: input };
}

function defaultOperator(): string {
  return process.env.USER || process.env.USERNAME || "local-user";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refused(
  status: TuiApprovalOutcomeStatus,
  reason: string,
  approvalId?: string,
  quorum?: ApprovalQuorumState | null,
): TuiApprovalOutcome {
  return {
    allowed: false,
    status,
    reason,
    ...(approvalId ? { approvalId } : {}),
    ...(quorum !== undefined ? { quorum } : {}),
  };
}

function bindingMismatch(
  record: ApprovalRecord,
  tool: string,
  inputDigest: string,
  quorum: ApprovalQuorumConfig | null,
): string | null {
  if (record.action.tool !== tool) {
    return `approval is bound to tool '${record.action.tool}', not '${tool}'`;
  }
  if (record.action.inputDigest !== inputDigest) {
    return "approval input digest does not match this action";
  }
  if (!record.action.s2ActionHash) {
    return "approval has no S2 action binding";
  }
  if (quorum) {
    if (!record.quorum || record.quorum.m !== quorum.m || record.quorum.n !== quorum.n) {
      return "approval quorum configuration does not match the prompt policy";
    }
  } else if (record.quorum) {
    return "approval requires a quorum but the prompt is not configured for one";
  }
  return null;
}

/** The exact stored record must be terminal-approved and, for quorum, verified. */
async function verifyLatest(
  store: TuiApprovalStore,
  recordId: string,
  tool: string,
  inputDigest: string,
  quorum: ApprovalQuorumConfig | null,
  verifyQuorum: QuorumVerifier | undefined,
  now: () => Date,
  waitOutcome: string,
): Promise<TuiApprovalOutcome> {
  let latest: ApprovalRecord | null;
  try {
    latest = await store.get(recordId);
  } catch (error) {
    return refused("unverified", `approval re-read failed: ${errorMessage(error)}`, recordId);
  }
  if (!latest) {
    return refused("unverified", `approval '${recordId}' disappeared while waiting`, recordId);
  }
  const mismatch = bindingMismatch(latest, tool, inputDigest, quorum);
  if (mismatch) return refused("unverified", mismatch, latest.id);

  const state = latest.quorum
    ? approvalQuorumState(latest.quorum, latest.votes ?? [])
    : null;

  if (latest.status !== "approved") {
    if (latest.status !== "pending") {
      return refused(latest.status, `approval '${latest.id}' ended as ${latest.status}`, latest.id, state);
    }
    if (waitOutcome === "timeout" || waitOutcome === "aborted" || waitOutcome === "unverified") {
      return refused(waitOutcome, `approval '${latest.id}' did not complete (${waitOutcome})`, latest.id, state);
    }
    return refused("pending", `approval '${latest.id}' is still pending`, latest.id, state);
  }
  if (latest.decision && latest.decision.outcome !== "approve") {
    return refused(
      "unverified",
      `approval '${latest.id}' is approved but its decision is a ${latest.decision.outcome}`,
      latest.id,
      state,
    );
  }

  if (quorum) {
    if (!latest.quorum) {
      return refused("unverified", `approval '${latest.id}' is approved without the required quorum record`, latest.id, state);
    }
    if (!verifyQuorum) {
      return refused("unverified", "quorum votes cannot be verified: no quorum verifier configured", latest.id, state);
    }
    const votes = latest.votes ?? [];
    const distinctSignedApprovers = new Set(
      votes
        .filter((vote) => vote.outcome === "approve" && vote.ticket)
        .map((vote) => vote.decidedBy),
    );
    if (distinctSignedApprovers.size < quorum.m) {
      return refused(
        "unverified",
        `only ${distinctSignedApprovers.size} distinct signed approvers; ${quorum.m} required`,
        latest.id,
        state,
      );
    }
    let verification: Awaited<ReturnType<QuorumVerifier>>;
    try {
      verification = await verifyQuorum({ record: latest, votes, now: now() });
    } catch (error) {
      return refused("unverified", `quorum verification failed: ${errorMessage(error)}`, latest.id, state);
    }
    if (!verification || verification.approved !== true) {
      return refused(
        "unverified",
        `quorum not verified: ${verification?.reason ?? "unknown reason"}`,
        latest.id,
        state,
      );
    }
    if (verification.quorumMet < quorum.m || verification.quorumMet !== votes.length) {
      return refused(
        "unverified",
        `quorum vote count mismatch: ${verification.quorumMet}/${votes.length}, ${quorum.m} required`,
        latest.id,
        state,
      );
    }
  }

  return {
    allowed: true,
    status: "approved",
    reason: quorum
      ? `approved by verified ${state?.met ?? quorum.m}-of-${quorum.n} quorum`
      : "approved by steward",
    approvalId: latest.id,
    quorum: state,
  };
}

/**
 * Open (or resume) a quorum-backed approval session for `tool`/`input`.
 *
 * Refusals before a session exists are returned as outcomes; once a record
 * exists, the returned session owns waiting, denying and aborting.
 */
export async function openQuorumApproval(
  tool: string,
  input: unknown,
  opts: TuiQuorumApprovalsOptions,
): Promise<OpenQuorumApprovalResult> {
  const now = (): Date => opts.now?.() ?? new Date();
  const quorum = opts.quorum ?? null;
  if (opts.configError) {
    return { ok: false, outcome: refused("request_failed", opts.configError) };
  }
  const invalidQuorum = validateQuorumConfig(quorum);
  if (invalidQuorum) {
    return {
      ok: false,
      outcome: refused("request_failed", `invalid quorum configuration: ${invalidQuorum}`),
    };
  }
  if (quorum && !opts.verifyQuorum) {
    return {
      ok: false,
      outcome: refused(
        "request_failed",
        "quorum approvals require a quorum verifier (approver ring)",
      ),
    };
  }
  if (input === undefined) {
    return {
      ok: false,
      outcome: refused(
        "request_failed",
        "tool input unavailable: an approval cannot be bound to the exact action",
      ),
    };
  }

  const args = approvalArgs(input);
  let inputDigest: string;
  try {
    inputDigest = approvalBindingDigest(tool, args);
  } catch (error) {
    return {
      ok: false,
      outcome: refused("request_failed", `cannot digest tool input: ${errorMessage(error)}`),
    };
  }

  let record: ApprovalRecord;
  try {
    if (opts.approvalId) {
      const existing = await opts.store.get(opts.approvalId);
      if (!existing) {
        return {
          ok: false,
          outcome: refused("unverified", `approval '${opts.approvalId}' was not found`, opts.approvalId),
        };
      }
      record = existing;
    } else {
      record = await opts.store.request({
        workspaceId: opts.workspaceId ?? "tui",
        kind: "tool_action",
        requester: {
          id: opts.requester?.id ?? "dirgha-tui",
          kind: opts.requester?.kind ?? "agent",
          ...(opts.requester?.label ? { label: opts.requester.label } : {}),
        },
        action: {
          tool,
          action: "invoke",
          target: opts.target ?? tool,
          input: { tool, args },
          inputDigest,
        },
        resource: {
          // The summary may embed tool input; redact secret-shaped values so
          // they are never persisted in the queue.
          summary: redactSecrets(
            opts.summary ?? `TUI prompt: '${tool}' requires approval`,
          ),
        },
        riskLevel: opts.riskLevel ?? "high",
        ttlSeconds: opts.ttlSeconds ?? 900,
        ...(quorum ? { quorum } : {}),
        now: now(),
      });
    }
  } catch (error) {
    return {
      ok: false,
      outcome: refused("request_failed", `approval request failed: ${errorMessage(error)}`),
    };
  }

  const mismatch = bindingMismatch(record, tool, inputDigest, quorum);
  if (mismatch) {
    const state = record.quorum ? approvalQuorumState(record.quorum, record.votes ?? []) : null;
    return { ok: false, outcome: refused("unverified", mismatch, record.id, state) };
  }

  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  let cached: TuiApprovalOutcome | null = null;
  let waiting: Promise<TuiApprovalOutcome> | null = null;

  // ── Display-only quorum progress observation ──────────────────────────────
  // There is no approval shortcut here. A refresh only re-reads the record and
  // republishes derived counts; `verifyLatest` remains the sole authority on
  // whether the action is allowed.
  const progressRequested = opts.progressIntervalMs ?? opts.pollIntervalMs ?? 1000;
  const progressIntervalMs =
    Number.isFinite(progressRequested) && progressRequested > 0
      ? Math.max(10, Math.floor(progressRequested))
      : 1000;
  let observedStatus: ApprovalRecord["status"] = record.status;
  let observedQuorum: ApprovalQuorumState | null = record.quorum
    ? approvalQuorumState(record.quorum, record.votes ?? [])
    : null;
  let progressTimer: ReturnType<typeof setTimeout> | null = null;
  let progressStopped = false;
  let refreshingProgress = false;
  const progressListeners = new Set<TuiQuorumProgressListener>();

  const currentProgress = (): TuiQuorumProgress => ({
    approvalId: record.id,
    status: observedStatus,
    quorum: observedQuorum
      ? {
          required: observedQuorum.required,
          met: observedQuorum.met,
          approvers: [...observedQuorum.approvers],
        }
      : null,
  });

  const sameProgress = (a: TuiQuorumProgress, b: TuiQuorumProgress): boolean =>
    a.status === b.status &&
    a.quorum?.required === b.quorum?.required &&
    a.quorum?.met === b.quorum?.met &&
    (a.quorum?.approvers.length ?? 0) === (b.quorum?.approvers.length ?? 0) &&
    (a.quorum?.approvers ?? []).every((name, index) => name === b.quorum?.approvers[index]);

  const notifyProgress = (): void => {
    if (progressStopped) return;
    const snapshot = currentProgress();
    for (const listener of [...progressListeners]) {
      try {
        listener(snapshot);
      } catch {
        // A rendering callback must never break the approval session.
      }
    }
  };

  const clearProgressTimer = (): void => {
    if (progressTimer !== null) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
  };

  const stopProgressObservation = (): void => {
    progressStopped = true;
    clearProgressTimer();
    progressListeners.clear();
  };

  const scheduleProgress = (): void => {
    if (progressStopped || progressListeners.size === 0 || progressTimer !== null) return;
    progressTimer = setTimeout(() => {
      progressTimer = null;
      void refreshProgress().finally(scheduleProgress);
    }, progressIntervalMs);
    // Never hold the process open just to draw a prompt count.
    (progressTimer as { unref?: () => void }).unref?.();
  };

  /**
   * Re-read the record and republish progress when it changed. Every failure
   * path is contained: a transient store error keeps the last good snapshot
   * and a record that no longer binds this action ends observation.
   */
  const refreshProgress = async (): Promise<void> => {
    if (progressStopped || refreshingProgress) return;
    refreshingProgress = true;
    try {
      let next: ApprovalRecord | null;
      try {
        next = await opts.store.get(record.id);
      } catch {
        // Transient store failure: keep the last observed snapshot.
        return;
      }
      if (progressStopped) return;
      if (!next || next.id !== record.id) {
        stopProgressObservation();
        return;
      }
      if (next.action.tool !== tool || next.action.inputDigest !== inputDigest) {
        // No longer the same approval; stop showing progress for it.
        stopProgressObservation();
        return;
      }
      const nextProgress: TuiQuorumProgress = {
        approvalId: next.id,
        status: next.status,
        quorum: next.quorum
          ? approvalQuorumState(next.quorum, next.votes ?? [])
          : null,
      };
      const previous = currentProgress();
      observedStatus = nextProgress.status;
      observedQuorum = nextProgress.quorum;
      if (!sameProgress(previous, nextProgress)) notifyProgress();
      if (
        next.status === "approved" ||
        next.status === "denied" ||
        next.status === "expired" ||
        next.status === "cancelled"
      ) {
        stopProgressObservation();
      }
    } catch {
      // Never reject out of a timer or a caller's refresh.
    } finally {
      refreshingProgress = false;
    }
  };

  const runWait = async (): Promise<TuiApprovalOutcome> => {
    try {
      const expiryMs = Date.parse(record.expiresAt);
      const remainingMs = Number.isFinite(expiryMs)
        ? Math.max(0, expiryMs - now().getTime())
        : undefined;
      const timeoutMs = opts.timeoutMs ?? remainingMs;
      const waiter =
        opts.waiter ??
        createDurableApprovalWaiter(
          { get: (id) => opts.store.get(id) },
          {
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
            ...(opts.verifyQuorum ? { verifyQuorum: opts.verifyQuorum } : {}),
            now,
          },
        );

      let outcome: Awaited<ReturnType<ApprovalWaiter["wait"]>>;
      try {
        outcome = await waiter.wait(record.id, {
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
          signal: controller.signal,
        });
      } catch (error) {
        return refused("unverified", `approval wait failed: ${errorMessage(error)}`, record.id);
      }
      return verifyLatest(
        opts.store,
        record.id,
        tool,
        inputDigest,
        quorum,
        opts.verifyQuorum,
        now,
        outcome.outcome,
      );
    } finally {
      // The wait is over; stop observing both the signal and quorum progress.
      opts.signal?.removeEventListener("abort", onAbort);
      stopProgressObservation();
    }
  };

  const session: TuiQuorumApprovalSession = {
    approvalId: record.id,
    record,
    quorum: () =>
      record.quorum ? approvalQuorumState(record.quorum, record.votes ?? []) : null,
    progress: currentProgress,
    subscribe(listener: TuiQuorumProgressListener): () => void {
      if (progressStopped) {
        // No further observation is possible; the final snapshot is still safe.
        try {
          listener(currentProgress());
        } catch {
          // Ignore listener errors.
        }
        return () => {};
      }
      progressListeners.add(listener);
      try {
        listener(currentProgress());
      } catch {
        // Ignore listener errors.
      }
      scheduleProgress();
      return () => {
        progressListeners.delete(listener);
        if (progressListeners.size === 0) clearProgressTimer();
      };
    },
    wait: () => {
      if (cached) return Promise.resolve(cached);
      if (waiting) return waiting;
      waiting = runWait().then((outcome) => {
        cached = outcome;
        return outcome;
      });
      return waiting;
    },
    async deny(reason: string): Promise<void> {
      // The prompt's deny already settles locally; stop drawing progress.
      stopProgressObservation();
      if (opts.store.decide) {
        try {
          await opts.store.decide(record.id, {
            decision: "deny",
            decidedBy: opts.operator ?? defaultOperator(),
            reason,
            idempotencyKey: `tui-deny:${record.id}`,
            now: now(),
          });
        } catch {
          // Best effort: the action is denied locally regardless.
        }
      }
      controller.abort();
    },
    abort(): void {
      stopProgressObservation();
      controller.abort();
    },
  };
  return { ok: true, session };
}
