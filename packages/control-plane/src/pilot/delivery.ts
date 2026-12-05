/**
 * Pilot delivery runs: the gated record of the work a signed pilot paid for.
 *
 * The pilot lifecycle (`contract.ts`) answers "where is the engagement?". A
 * delivery run answers "what happened during delivery, and who approved each
 * irreversible step?". It is a separate machine with its own states so that a
 * pilot can be `running` while one run is `blocked` and the next is `queued`:
 *
 *   queued -> running -> review -> closed
 *                 \        \
 *                  -> blocked -> (the state it paused at) | closed
 *
 * `blocked` is the only side state. It remembers `resumeState`, so an unblock
 * returns the run to where it actually stopped instead of replaying the chain.
 * `closed` is terminal. `review` enters it normally; a run that never started
 * (`queued`) or one that is `blocked` may be abandoned straight to `closed`, so
 * a refused or withdrawn engagement can still end and free the live slot.
 *
 * This module is pure. It never reads the database, never calls a model, never
 * fetches a URL and never sends, signs or bills anything. `routes.ts` loads the
 * facts, `store.ts` applies the move, and the decision is made here from the
 * facts it is handed.
 *
 * Integrate-first decision (factory POLICY.md, AGENTS.md section 0): the candidate
 * OSS for a state machine was XState 5 (MIT). It was not adopted. The five states
 * and the checks that gate them are the product's differentiator - a signed
 * proposal, a stored human approval and a non-empty evidence bundle are domain
 * rules XState cannot express - so a dependency would add supply-chain surface
 * without removing the code that matters. XState is 50 KB of interpreter for a
 * 40-line table; this module stays dependency-free and auditable beside
 * `lifecycle.ts`. The commodity parts this feature needs (HTTP, guards, SQLite,
 * hashing) are already adopted, not rebuilt.
 */

import type { ProposalStatus } from "./contract.ts";

export const DELIVERY_STATES = ["queued", "running", "review", "closed", "blocked"] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** The state a blocked run resumes at. `blocked` and `closed` can never be one. */
export type DeliveryResumeState = Exclude<DeliveryState, "blocked" | "closed">;

/** A bounded vocabulary, so the public summary is a label and never free text. */
export const DELIVERY_EVIDENCE_KINDS = ["trace", "report", "log", "artifact", "other"] as const;
export type DeliveryEvidenceKind = (typeof DELIVERY_EVIDENCE_KINDS)[number];

/** Every closed run states how it ended. */
export const DELIVERY_OUTCOMES = ["delivered", "abandoned", "failed"] as const;
export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number];

export const DELIVERY_APPROVAL_DECISIONS = ["approved", "refused"] as const;
export type DeliveryApprovalDecision = (typeof DELIVERY_APPROVAL_DECISIONS)[number];

/** The forward chain, plus `blocked` as an explicit side state. */
const NEXT: Record<Exclude<DeliveryState, "blocked">, readonly DeliveryState[]> = {
  // `queued -> closed` is the explicit abandonment path: a refused or withdrawn
  // run still has to end, and an unclosed run would hold the one-live-run slot.
  queued: ["running", "blocked", "closed"],
  running: ["review", "blocked"],
  review: ["closed", "blocked"],
  closed: [],
};

/** The pilot stages at which a delivery run may be created. */
export const DELIVERY_OPEN_STAGES = ["qualified", "proposed", "signed", "onboarding", "running", "review"] as const;

export function isDeliveryState(value: unknown): value is DeliveryState {
  return typeof value === "string" && (DELIVERY_STATES as readonly string[]).includes(value);
}

export function isDeliveryResumeState(value: unknown): value is DeliveryResumeState {
  return value === "queued" || value === "running" || value === "review";
}

export function isDeliveryEvidenceKind(value: unknown): value is DeliveryEvidenceKind {
  return typeof value === "string" && (DELIVERY_EVIDENCE_KINDS as readonly string[]).includes(value);
}

export function isDeliveryOutcome(value: unknown): value is DeliveryOutcome {
  return typeof value === "string" && (DELIVERY_OUTCOMES as readonly string[]).includes(value);
}

/** The states a run may move to, given where it is and what it paused at. */
export function allowedDeliveryTransitions(from: DeliveryState, resumeState: DeliveryResumeState | null): DeliveryState[] {
  if (from === "blocked") {
    const resume: DeliveryResumeState = isDeliveryResumeState(resumeState) ? resumeState : "queued";
    return [resume, "closed"];
  }
  return [...NEXT[from]];
}

export interface DeliveryRunRow {
  id: string;
  requestId: string;
  state: DeliveryState;
  owner: string;
  outcome: DeliveryOutcome | null;
  reviewNote: string | null;
  evidenceBundlePath: string | null;
  blockedReason: string | null;
  resumeState: DeliveryResumeState | null;
  approvalDecision: DeliveryApprovalDecision | null;
  approvedBy: string | null;
  approvedAt: string | null;
  approvalReason: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryEvidenceRow {
  id: string;
  runId: string;
  /** An opaque reference the operator recorded. Nothing reads or fetches it. */
  path: string;
  kind: DeliveryEvidenceKind;
  recordedBy: string;
  recordedAt: string;
}

export type DeliveryTransitionCode =
  | "illegal_transition"
  | "blocked_reason_required"
  | "proposal_not_signed"
  | "approval_required"
  | "approval_refused"
  | "outcome_required"
  | "review_note_required"
  | "evidence_bundle_required"
  | "evidence_required";

export interface DeliveryFacts {
  state: DeliveryState;
  resumeState: DeliveryResumeState | null;
  /** The pilot request's current proposal status, or null when there is none. */
  proposalStatus: ProposalStatus | null;
  /** The run's own stored approval record, if a human has decided it. */
  approvalDecision: DeliveryApprovalDecision | null;
  evidenceCount: number;
  evidenceBundlePath: string | null;
  reviewNote: string | null;
  blockedReason: string | null;
  outcome: DeliveryOutcome | null;
}

export interface DeliveryDecision {
  ok: boolean;
  code?: DeliveryTransitionCode;
  message?: string;
}

const OK: DeliveryDecision = { ok: true };

/**
 * The delivery gate. The order is the policy:
 *
 *   1. the move must exist in the run's state machine -> illegal_transition
 *   2. entering `blocked` must say why                  -> blocked_reason_required
 *   3. entering `running` needs a signed proposal        -> proposal_not_signed
 *      and a human's recorded approval                  -> approval_required / approval_refused
 *   4. entering `closed` needs the outcome, the review note, the evidence
 *      bundle reference and at least one evidence row    -> *_required
 *
 * Step 3 before step 4 is deliberate: a missing approval is reported as such
 * even when the run would also fail its evidence preconditions.
 */
export function decideDeliveryTransition(facts: DeliveryFacts, target: DeliveryState): DeliveryDecision {
  if (target === facts.state) {
    return { ok: false, code: "illegal_transition", message: `Delivery run is already ${target}` };
  }
  if (!allowedDeliveryTransitions(facts.state, facts.resumeState).includes(target)) {
    return {
      ok: false,
      code: "illegal_transition",
      message: `Cannot move a delivery run from ${facts.state} to ${target}`,
    };
  }

  if (target === "blocked") {
    if (!facts.blockedReason?.trim()) {
      return { ok: false, code: "blocked_reason_required", message: "Blocking a delivery run requires a reason" };
    }
    return OK;
  }

  if (target === "running") {
    if (facts.proposalStatus !== "signed") {
      return {
        ok: false,
        code: "proposal_not_signed",
        message: "A delivery run may only start against a signed proposal",
      };
    }
    if (facts.approvalDecision === null) {
      return {
        ok: false,
        code: "approval_required",
        message: "Starting a delivery run requires an explicit human approval record",
      };
    }
    if (facts.approvalDecision === "refused") {
      return {
        ok: false,
        code: "approval_refused",
        message: "This delivery run was refused; that decision is final",
      };
    }
  }

  if (target === "closed") {
    if (facts.outcome === null) {
      return { ok: false, code: "outcome_required", message: "Closing a delivery run requires an outcome" };
    }
    if (!facts.reviewNote?.trim()) {
      return { ok: false, code: "review_note_required", message: "Closing a delivery run requires a review note" };
    }
    if (!facts.evidenceBundlePath?.trim()) {
      return {
        ok: false,
        code: "evidence_bundle_required",
        message: "Closing a delivery run requires an evidence bundle reference",
      };
    }
    if (facts.evidenceCount < 1) {
      return { ok: false, code: "evidence_required", message: "Closing a delivery run requires at least one evidence path" };
    }
  }

  return OK;
}
