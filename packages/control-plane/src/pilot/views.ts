/**
 * The two API shapes this slice exposes.
 *
 * The public shape is deliberately narrower than the admin one: it carries only
 * what the requester typed in, plus the stage, the score band and the proposal
 * they would already have been sent. Approval identities, scoring factors,
 * internal notes and the honeypot verdict are operator information and never
 * leave the admin surface.
 */

import type {
  PilotApprovalRow,
  PilotEventRow,
  PilotOnboardingRow,
  PilotProposalDocumentRow,
  PilotProposalRow,
  PilotRequestRow,
  Signer,
} from "./contract.ts";
import type { DeliveryEvidenceRow, DeliveryRunRow } from "./delivery.ts";
import { onboardingComplete } from "./contract.ts";
import { readQualification } from "./qualify.ts";

const NEXT_STEP: Record<PilotRequestRow["stage"], string> = {
  intake: "Your request is queued for a human review of the fit.",
  qualified: "We are drafting the scope and price band for your pilot.",
  proposed: "A proposal is ready: review it, then sign the referenced document.",
  signed: "Signature recorded. Onboarding is being scheduled.",
  onboarding: "Onboarding is in progress: kickoff, access and success criteria.",
  running: "Delivery is running; every irreversible step is review-gated.",
  review: "Deliverables are in review.",
  closed: "This pilot is closed.",
};

function jsonArray<T>(json: string): T[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function jsonObject(json: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function proposalView(
  row: PilotProposalRow,
  document: PilotProposalDocumentRow | null,
): Record<string, unknown> {
  return {
    id: row.id,
    version: row.version,
    status: row.status,
    scopeSummary: row.scopeSummary,
    priceBand: row.priceBand,
    deliverables: jsonArray<string>(row.deliverablesJson),
    exclusions: jsonArray<string>(row.exclusionsJson),
    documentRef: row.documentRef,
    signers: jsonArray<Signer>(row.signersJson),
    // Metadata only. The Markdown and HTML are fetched from the document route
    // so the queue stays small and the canonical bytes have one source.
    document: document
      ? {
          templateId: document.templateId,
          startDate: document.startDate,
          endDate: document.endDate,
          acceptanceCriteria: jsonArray<string>(document.acceptanceCriteriaJson),
          sha256: document.sha256,
          renderedAt: document.renderedAt,
        }
      : null,
    sentAt: row.sentAt,
    decidedAt: row.decidedAt,
  };
}

/**
 * The signing handoff: a state, not an integration. It says a signature is
 * required, which document carries it and who has to sign. Nothing here talks to
 * an e-sign provider; `status: "sent"` means the operator recorded that the
 * document went out.
 */
export function signatureHandoff(proposal: PilotProposalRow | null): Record<string, unknown> | null {
  if (!proposal || proposal.status !== "sent") return null;
  return {
    required: true,
    state: "awaiting_signature",
    proposalId: proposal.id,
    documentRef: proposal.documentRef,
    signers: jsonArray<Signer>(proposal.signersJson),
    requestedAt: proposal.sentAt,
  };
}

/**
 * The delivery summary the requester sees: where the run is and what the latest
 * evidence is, by bounded label and time. Owner, approval actor, review note,
 * blocked reason and every evidence path stay on the admin surface: a path can
 * carry a host or a customer name, and a note is internal by definition.
 */
export function publicDeliveryView(
  run: DeliveryRunRow,
  evidence: DeliveryEvidenceRow[],
): Record<string, unknown> {
  const latest = evidence[evidence.length - 1] ?? null;
  return {
    state: run.state,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    outcome: run.outcome,
    evidence: {
      count: evidence.length,
      latest: latest ? { kind: latest.kind, recordedAt: latest.recordedAt } : null,
    },
  };
}

/** The operator shape: the approval record, the notes and every evidence path. */
export function adminDeliveryView(
  run: DeliveryRunRow,
  evidence: DeliveryEvidenceRow[],
): Record<string, unknown> {
  return {
    id: run.id,
    state: run.state,
    owner: run.owner,
    outcome: run.outcome,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    resumeState: run.resumeState,
    blockedReason: run.blockedReason,
    reviewNote: run.reviewNote,
    evidenceBundlePath: run.evidenceBundlePath,
    approval: run.approvalDecision
      ? {
          decision: run.approvalDecision,
          actor: run.approvedBy,
          at: run.approvedAt,
          reason: run.approvalReason,
        }
      : null,
    evidenceCount: evidence.length,
    evidence: evidence.map((row) => ({
      id: row.id,
      path: row.path,
      kind: row.kind,
      recordedBy: row.recordedBy,
      recordedAt: row.recordedAt,
    })),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export function publicPilotView(
  request: PilotRequestRow,
  proposal: PilotProposalRow | null,
  document: PilotProposalDocumentRow | null,
  delivery: DeliveryRunRow | null = null,
  deliveryEvidence: DeliveryEvidenceRow[] = [],
): Record<string, unknown> {
  const qualification = readQualification(request.qualificationJson);
  return {
    publicId: request.publicId,
    stage: request.stage,
    org: request.org,
    contactName: request.contactName,
    contactEmail: request.contactEmail,
    target: request.target,
    targetKind: request.targetKind,
    scope: request.scope,
    dataSensitivity: request.dataSensitivity,
    timeline: request.timeline,
    budgetBand: request.budgetBand,
    source: request.source,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
    qualification: qualification
      ? {
          version: qualification.version,
          band: qualification.band,
          score: qualification.score,
          maxScore: qualification.maxScore,
        }
      : null,
    nextStep: NEXT_STEP[request.stage],
    proposal: proposal ? proposalView(proposal, document) : null,
    signature: signatureHandoff(proposal),
    delivery: delivery ? publicDeliveryView(delivery, deliveryEvidence) : null,
  };
}

export function adminPilotListItem(request: PilotRequestRow): Record<string, unknown> {
  const qualification = readQualification(request.qualificationJson);
  return {
    id: request.id,
    publicId: request.publicId,
    org: request.org,
    contactName: request.contactName,
    contactEmail: request.contactEmail,
    target: request.target,
    targetKind: request.targetKind,
    stage: request.stage,
    band: qualification?.band ?? null,
    score: qualification?.score ?? null,
    budgetBand: request.budgetBand,
    timeline: request.timeline,
    dataSensitivity: request.dataSensitivity,
    honeypot: request.honeypot,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
  };
}

export function onboardingView(row: PilotOnboardingRow | null): Record<string, unknown> | null {
  if (!row) return null;
  return {
    kickoffDone: row.kickoffDone === 1,
    accessDone: row.accessDone === 1,
    dataHandlingDone: row.dataHandlingDone === 1,
    successCriteria: row.successCriteria,
    owner: row.owner,
    complete: onboardingComplete(row),
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  };
}

function approvalView(row: PilotApprovalRow): Record<string, unknown> {
  return {
    gate: row.gate,
    decision: row.decision,
    approverUserId: row.approverUserId,
    approverEmail: row.approverEmail,
    note: row.note,
    decidedAt: row.decidedAt,
  };
}

export function adminPilotView(input: {
  request: PilotRequestRow;
  proposal: PilotProposalRow | null;
  document: PilotProposalDocumentRow | null;
  approvals: PilotApprovalRow[];
  onboarding: PilotOnboardingRow | null;
  events: PilotEventRow[];
}): Record<string, unknown> {
  return {
    request: {
      ...adminPilotListItem(input.request),
      scope: input.request.scope,
      consent: input.request.consent === 1,
      source: input.request.source,
    },
    qualification: readQualification(input.request.qualificationJson),
    proposal: input.proposal ? proposalView(input.proposal, input.document) : null,
    signature: signatureHandoff(input.proposal),
    approvals: input.approvals.map(approvalView),
    onboarding: onboardingView(input.onboarding),
    events: input.events.map((event) => ({
      type: event.type,
      actor: event.actor,
      detail: jsonObject(event.detailJson),
      createdAt: event.createdAt,
    })),
  };
}
