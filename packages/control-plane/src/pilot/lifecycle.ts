/**
 * The lifecycle gate.
 *
 * `decideTransition` is the one place that answers "may this request enter that
 * stage?" — and it answers from facts the caller loaded, never from the request
 * body and never from a model. The order of the checks is the policy:
 *
 *   1. the move must exist in the chain     -> illegal_transition
 *   2. `closed` must say why                -> note_required
 *   3. a gated stage needs a decision       -> approval_required / approval_refused
 *   4. the stage's own preconditions        -> qualification / proposal / onboarding
 *
 * Step 3 before step 4 is deliberate: a human approval that is missing is
 * reported as such even when the request would also fail its own precondition.
 * The operator then knows which fact to fix first.
 */

import { allowedTransitions, gateForStage, type PilotStage } from "./contract.ts";
import type { QualificationBand } from "./qualify.ts";

export type TransitionCode =
  | "illegal_transition"
  | "note_required"
  | "approval_required"
  | "approval_refused"
  | "qualification_blocked"
  | "proposal_not_signed"
  | "onboarding_incomplete";

export interface TransitionFacts {
  stage: PilotStage;
  band: QualificationBand;
  honeypot: "clean" | "tripped";
  /** The decision stored for the target stage's gate, if any. */
  gateDecision: "approved" | "refused" | null;
  /** The current proposal's status, if one exists. */
  proposalStatus: "draft" | "sent" | "signed" | "declined" | null;
  onboardingComplete: boolean;
  note: string | null;
}

export interface TransitionDecision {
  ok: boolean;
  code?: TransitionCode;
  message?: string;
}

const OK: TransitionDecision = { ok: true };

export function decideTransition(facts: TransitionFacts, target: PilotStage): TransitionDecision {
  if (target === facts.stage) {
    return { ok: false, code: "illegal_transition", message: `Request is already at stage ${target}` };
  }
  if (!allowedTransitions(facts.stage).includes(target)) {
    return {
      ok: false,
      code: "illegal_transition",
      message: `Cannot move from ${facts.stage} to ${target}`,
    };
  }

  const note = facts.note?.trim() ?? "";
  if (target === "closed" && note.length === 0) {
    return { ok: false, code: "note_required", message: "Closing a pilot requires a reason" };
  }

  const gate = gateForStage(target);
  if (gate) {
    if (facts.gateDecision === null) {
      return {
        ok: false,
        code: "approval_required",
        message: `Stage ${target} requires an approved human decision for gate ${gate}`,
      };
    }
    if (facts.gateDecision === "refused") {
      return {
        ok: false,
        code: "approval_refused",
        message: `Gate ${gate} was refused; that decision is final`,
      };
    }
  }

  if (target === "qualified") {
    if (facts.honeypot === "tripped") {
      return { ok: false, code: "qualification_blocked", message: "A tripped honeypot can never be qualified" };
    }
    if (facts.band !== "accept") {
      return {
        ok: false,
        code: "qualification_blocked",
        message: `Deterministic score band is ${facts.band}; only an accept band may qualify`,
      };
    }
  }

  if (target === "signed" && facts.proposalStatus !== "signed") {
    return {
      ok: false,
      code: "proposal_not_signed",
      message: "The current proposal is not recorded as signed",
    };
  }

  if (target === "running" && !facts.onboardingComplete) {
    return {
      ok: false,
      code: "onboarding_incomplete",
      message: "Kickoff, access, data handling, success criteria and an owner are all required",
    };
  }

  return OK;
}
