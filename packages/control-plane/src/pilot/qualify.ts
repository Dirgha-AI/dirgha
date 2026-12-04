/**
 * Deterministic pilot qualification.
 *
 * A pure function of the structured intake: same fields in, same score out, with
 * no clock, no randomness, no model call and no network. Every point is
 * attributable to one field, so a stored decision can be replayed and audited
 * months later — the reason a founder could not explain a rejection is exactly
 * the thing this module exists to prevent.
 *
 * The weights are a stated commercial position, not a measurement:
 *   budget fit 30 · urgency 25 · data sensitivity 15 · scope clarity 15 · target kind 10
 * Maximum 95. `accept >= 60`, `review >= 40`, below that `decline`.
 */

import type { BudgetBand, DataSensitivity, HoneypotResult, TargetKind, Timeline } from "./contract.ts";

export const QUALIFICATION_VERSION = "pilot-qualification/1";
export const MAX_SCORE = 95;
export const ACCEPT_THRESHOLD = 60;
export const REVIEW_THRESHOLD = 40;

export type QualificationBand = "accept" | "review" | "decline";

export interface QualificationFactor {
  field: string;
  value: string;
  points: number;
  max: number;
}

export interface Qualification {
  version: typeof QUALIFICATION_VERSION;
  score: number;
  maxScore: number;
  thresholds: { accept: number; review: number };
  band: QualificationBand;
  factors: QualificationFactor[];
  /** Named rules that changed the band, or explain why a field scored zero. */
  overrides: string[];
}

export interface QualificationInput {
  targetKind: TargetKind;
  scope: string;
  dataSensitivity: DataSensitivity;
  timeline: Timeline;
  budgetBand: BudgetBand;
  honeypot: HoneypotResult;
}

const BUDGET_POINTS: Record<BudgetBand, number> = {
  under_5k: 0,
  "5k_15k": 15,
  "15k_40k": 25,
  "40k_plus": 30,
  undisclosed: 5,
};

const TIMELINE_POINTS: Record<Timeline, number> = {
  immediate: 25,
  this_quarter: 20,
  next_quarter: 10,
  exploring: 0,
};

const SENSITIVITY_POINTS: Record<DataSensitivity, number> = {
  public: 15,
  internal: 15,
  confidential: 10,
  regulated: 5,
};

const TARGET_POINTS: Record<TargetKind, number> = {
  repo: 10,
  url: 5,
};

/** Scope clarity is a length band: 200+ characters describe a job, 20 say nothing. */
function scopePoints(scope: string): number {
  const length = scope.trim().length;
  if (length >= 200) return 15;
  if (length >= 80) return 10;
  return 5;
}

function bandFor(score: number): QualificationBand {
  if (score >= ACCEPT_THRESHOLD) return "accept";
  if (score >= REVIEW_THRESHOLD) return "review";
  return "decline";
}

export function qualify(input: QualificationInput): Qualification {
  const factors: QualificationFactor[] = [
    {
      field: "budgetBand",
      value: input.budgetBand,
      points: BUDGET_POINTS[input.budgetBand],
      max: 30,
    },
    {
      field: "timeline",
      value: input.timeline,
      points: TIMELINE_POINTS[input.timeline],
      max: 25,
    },
    {
      field: "dataSensitivity",
      value: input.dataSensitivity,
      points: SENSITIVITY_POINTS[input.dataSensitivity],
      max: 15,
    },
    {
      field: "scope",
      value: `length:${input.scope.trim().length}`,
      points: scopePoints(input.scope),
      max: 15,
    },
    {
      field: "targetKind",
      value: input.targetKind,
      points: TARGET_POINTS[input.targetKind],
      max: 10,
    },
  ];

  const score = factors.reduce((total, factor) => total + factor.points, 0);
  const overrides: string[] = [];
  let band = bandFor(score);

  // A tripped honeypot is stored, not silently dropped. It can never be
  // qualified, whatever the commercial fields look like.
  if (input.honeypot === "tripped") {
    overrides.push("honeypot_tripped");
    band = "decline";
  }

  // Regulated data is never auto-accepted: the score still informs the
  // operator, but a human decides after the data-handling review.
  if (input.dataSensitivity === "regulated" && band === "accept") {
    overrides.push("regulated_data_requires_review");
    band = "review";
  }

  if (band === "decline" && overrides.length === 0) {
    overrides.push("below_review_threshold");
  }

  return {
    version: QUALIFICATION_VERSION,
    score,
    maxScore: MAX_SCORE,
    thresholds: { accept: ACCEPT_THRESHOLD, review: REVIEW_THRESHOLD },
    band,
    factors,
    overrides,
  };
}

/** Parse a stored qualification, or `null` when the column cannot be trusted. */
export function readQualification(json: string): Qualification | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (record.version !== QUALIFICATION_VERSION) return null;
    if (typeof record.score !== "number" || typeof record.band !== "string") return null;
    if (!Array.isArray(record.factors)) return null;
    return parsed as Qualification;
  } catch {
    return null;
  }
}
