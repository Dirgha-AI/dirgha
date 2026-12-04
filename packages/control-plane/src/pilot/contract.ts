/**
 * The Pilot OS contract: the vocabulary, the row shapes and the lifecycle.
 *
 * This module is pure. It decides *whether* a stage change is legal from facts
 * it is handed; it never reads the database, never calls a model and never
 * sends anything. `lifecycle.ts` holds the decision, `store.ts` performs it and
 * `routes.ts` binds it to HTTP.
 *
 * The lifecycle is a fixed forward chain:
 *
 *   intake -> qualified -> proposed -> signed -> onboarding -> running -> review -> closed
 *
 * `closed` is reachable from any live stage because a pilot can be abandoned or
 * declined at any point; every other move is exactly one stage forward. Nothing
 * moves backwards, nothing skips a stage, and `closed` is terminal.
 */

export const PILOT_STAGES = [
  "intake",
  "qualified",
  "proposed",
  "signed",
  "onboarding",
  "running",
  "review",
  "closed",
] as const;

export type PilotStage = (typeof PILOT_STAGES)[number];

/**
 * The three irreversible commitments. Each one needs a stored human approval
 * before the request may enter that stage — the approval is the gate, not the
 * HTTP call that follows it.
 */
export const PILOT_GATES = ["qualified", "signed", "running"] as const;

export type PilotGate = (typeof PILOT_GATES)[number];

export const DATA_SENSITIVITY = ["public", "internal", "confidential", "regulated"] as const;
export type DataSensitivity = (typeof DATA_SENSITIVITY)[number];

export const TIMELINES = ["immediate", "this_quarter", "next_quarter", "exploring"] as const;
export type Timeline = (typeof TIMELINES)[number];

export const BUDGET_BANDS = ["under_5k", "5k_15k", "15k_40k", "40k_plus", "undisclosed"] as const;
export type BudgetBand = (typeof BUDGET_BANDS)[number];

export const TARGET_KINDS = ["repo", "url"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const PROPOSAL_STATUSES = ["draft", "sent", "signed", "declined"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const APPROVAL_DECISIONS = ["approved", "refused"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const SIGNER_ROLES = ["client", "dirgha"] as const;
export type SignerRole = (typeof SIGNER_ROLES)[number];

export type HoneypotResult = "clean" | "tripped";

const NEXT_STAGE: Record<PilotStage, PilotStage | null> = {
  intake: "qualified",
  qualified: "proposed",
  proposed: "signed",
  signed: "onboarding",
  onboarding: "running",
  running: "review",
  review: "closed",
  closed: null,
};

/** The stages a request may move to from `from`. Never includes `from`. */
export function allowedTransitions(from: PilotStage): PilotStage[] {
  const next = NEXT_STAGE[from];
  if (!next) return [];
  return next === "closed" ? ["closed"] : [next, "closed"];
}

export function isPilotStage(value: unknown): value is PilotStage {
  return typeof value === "string" && (PILOT_STAGES as readonly string[]).includes(value);
}

export function isPilotGate(value: unknown): value is PilotGate {
  return typeof value === "string" && (PILOT_GATES as readonly string[]).includes(value);
}

export function isProposalStatus(value: unknown): value is ProposalStatus {
  return typeof value === "string" && (PROPOSAL_STATUSES as readonly string[]).includes(value);
}

/** The gate that must already be approved before entering `stage`. */
export function gateForStage(stage: PilotStage): PilotGate | null {
  return isPilotGate(stage) ? stage : null;
}

/** Stage order, used to reject an approval recorded for a stage already passed. */
export function stageIndex(stage: PilotStage): number {
  return PILOT_STAGES.indexOf(stage);
}

export interface PilotRequestRow {
  id: string;
  publicId: string;
  workspaceId: string;
  org: string;
  contactName: string;
  contactEmail: string;
  target: string;
  targetKind: TargetKind;
  scope: string;
  dataSensitivity: DataSensitivity;
  timeline: Timeline;
  budgetBand: BudgetBand;
  /** Always 1: an intake without consent is refused before it is stored. */
  consent: number;
  source: string;
  honeypot: HoneypotResult;
  stage: PilotStage;
  qualificationJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface PilotProposalRow {
  id: string;
  requestId: string;
  version: number;
  scopeSummary: string;
  priceBand: BudgetBand;
  deliverablesJson: string;
  exclusionsJson: string;
  /** Reference to the document a signature will be attached to. Never a URL we fetch. */
  documentRef: string;
  status: ProposalStatus;
  statusNote: string | null;
  signersJson: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  decidedAt: string | null;
}

/**
 * The rendered document that belongs to exactly one proposal version.
 *
 * `markdown` is the canonical snapshot, not a view rebuilt from today's fields:
 * once written it is never updated, so the stored `sha256` stays true even if a
 * later template or dependency version would render differently. HTML is
 * derived from these bytes on read.
 */
export interface PilotProposalDocumentRow {
  proposalId: string;
  templateId: string;
  startDate: string;
  endDate: string;
  acceptanceCriteriaJson: string;
  markdown: string;
  sha256: string;
  renderedAt: string;
}

export interface PilotApprovalRow {
  id: string;
  requestId: string;
  gate: PilotGate;
  decision: ApprovalDecision;
  approverUserId: string;
  approverEmail: string;
  note: string | null;
  decidedAt: string;
}

export interface PilotOnboardingRow {
  requestId: string;
  kickoffDone: number;
  accessDone: number;
  dataHandlingDone: number;
  successCriteria: string | null;
  owner: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface PilotEventRow {
  id: string;
  requestId: string;
  type: string;
  detailJson: string;
  actor: string;
  createdAt: string;
}

export interface Signer {
  name: string;
  email: string;
  role: SignerRole;
}

/** Every stored checklist item must be true before `running` may open. */
export function onboardingComplete(row: PilotOnboardingRow | null): boolean {
  if (!row) return false;
  return (
    row.kickoffDone === 1 &&
    row.accessDone === 1 &&
    row.dataHandlingDone === 1 &&
    typeof row.successCriteria === "string" &&
    row.successCriteria.trim().length > 0 &&
    typeof row.owner === "string" &&
    row.owner.trim().length > 0
  );
}
