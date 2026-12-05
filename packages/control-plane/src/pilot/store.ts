/**
 * Pilot OS persistence.
 *
 * Every statement about a pilot lives here, against this slice's own tables
 * (`repo.db` is exposed for exactly that). The two guarded updates — stage and
 * proposal status — include the expected previous value in their `WHERE`, so a
 * second writer can never double-apply a transition that the lifecycle gate
 * approved once.
 */

import type { DatabaseSync } from "node:sqlite";
import { newId } from "../lib/crypto.ts";
import type {
  DeliveryApprovalDecision,
  DeliveryEvidenceKind,
  DeliveryEvidenceRow,
  DeliveryOutcome,
  DeliveryResumeState,
  DeliveryRunRow,
  DeliveryState,
} from "./delivery.ts";
import type {
  ApprovalDecision,
  BudgetBand,
  DataSensitivity,
  HoneypotResult,
  PilotApprovalRow,
  PilotEventRow,
  PilotGate,
  PilotOnboardingRow,
  PilotProposalDocumentRow,
  PilotProposalRow,
  PilotRequestRow,
  PilotStage,
  ProposalStatus,
  Signer,
  TargetKind,
  Timeline,
} from "./contract.ts";

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function immediate<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // the transaction is already closed
    }
    throw error;
  }
}

function toRequest(row: Row): PilotRequestRow {
  return {
    id: str(row.id),
    publicId: str(row.public_id),
    workspaceId: str(row.workspace_id),
    org: str(row.org),
    contactName: str(row.contact_name),
    contactEmail: str(row.contact_email),
    target: str(row.target),
    targetKind: str(row.target_kind) as TargetKind,
    scope: str(row.scope),
    dataSensitivity: str(row.data_sensitivity) as DataSensitivity,
    timeline: str(row.timeline) as Timeline,
    budgetBand: str(row.budget_band) as BudgetBand,
    consent: num(row.consent),
    source: str(row.source),
    honeypot: str(row.honeypot) as HoneypotResult,
    stage: str(row.stage) as PilotStage,
    qualificationJson: str(row.qualification_json),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toProposal(row: Row): PilotProposalRow {
  return {
    id: str(row.id),
    requestId: str(row.request_id),
    version: num(row.version),
    scopeSummary: str(row.scope_summary),
    priceBand: str(row.price_band) as BudgetBand,
    deliverablesJson: str(row.deliverables_json),
    exclusionsJson: str(row.exclusions_json),
    documentRef: str(row.document_ref),
    status: str(row.status) as ProposalStatus,
    statusNote: nullableStr(row.status_note),
    signersJson: str(row.signers_json),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    sentAt: nullableStr(row.sent_at),
    decidedAt: nullableStr(row.decided_at),
  };
}

function toProposalDocument(row: Row): PilotProposalDocumentRow {
  return {
    proposalId: str(row.proposal_id),
    templateId: str(row.template_id),
    startDate: str(row.start_date),
    endDate: str(row.end_date),
    acceptanceCriteriaJson: str(row.acceptance_criteria_json),
    markdown: str(row.markdown),
    sha256: str(row.sha256),
    renderedAt: str(row.rendered_at),
  };
}

function toApproval(row: Row): PilotApprovalRow {
  return {
    id: str(row.id),
    requestId: str(row.request_id),
    gate: str(row.gate) as PilotGate,
    decision: str(row.decision) as ApprovalDecision,
    approverUserId: str(row.approver_user_id),
    approverEmail: str(row.approver_email),
    note: nullableStr(row.note),
    decidedAt: str(row.decided_at),
  };
}

function toOnboarding(row: Row): PilotOnboardingRow {
  return {
    requestId: str(row.request_id),
    kickoffDone: num(row.kickoff_done),
    accessDone: num(row.access_done),
    dataHandlingDone: num(row.data_handling_done),
    successCriteria: nullableStr(row.success_criteria),
    owner: nullableStr(row.owner),
    updatedBy: str(row.updated_by),
    updatedAt: str(row.updated_at),
  };
}

function toEvent(row: Row): PilotEventRow {
  return {
    id: str(row.id),
    requestId: str(row.request_id),
    type: str(row.type),
    detailJson: str(row.detail_json),
    actor: str(row.actor),
    createdAt: str(row.created_at),
  };
}

function toDeliveryRun(row: Row): DeliveryRunRow {
  return {
    id: str(row.id),
    requestId: str(row.request_id),
    state: str(row.state) as DeliveryState,
    owner: str(row.owner),
    outcome: (nullableStr(row.outcome) as DeliveryOutcome | null),
    reviewNote: nullableStr(row.review_note),
    evidenceBundlePath: nullableStr(row.evidence_bundle_path),
    blockedReason: nullableStr(row.blocked_reason),
    resumeState: (nullableStr(row.resume_state) as DeliveryResumeState | null),
    approvalDecision: (nullableStr(row.approval_decision) as DeliveryApprovalDecision | null),
    approvedBy: nullableStr(row.approved_by),
    approvedAt: nullableStr(row.approved_at),
    approvalReason: nullableStr(row.approval_reason),
    startedAt: nullableStr(row.started_at),
    endedAt: nullableStr(row.ended_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toDeliveryEvidence(row: Row): DeliveryEvidenceRow {
  return {
    id: str(row.id),
    runId: str(row.run_id),
    path: str(row.path),
    kind: str(row.kind) as DeliveryEvidenceKind,
    recordedBy: str(row.recorded_by),
    recordedAt: str(row.recorded_at),
  };
}

export interface NewRequestInput {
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
  consent: number;
  source: string;
  honeypot: HoneypotResult;
  qualificationJson: string;
  createdAt: string;
}

export function insertRequest(db: DatabaseSync, input: NewRequestInput): PilotRequestRow {
  db.prepare(
    `INSERT INTO pilot_requests (
       id, public_id, workspace_id, org, contact_name, contact_email, target, target_kind, scope,
       data_sensitivity, timeline, budget_band, consent, source, honeypot, stage, qualification_json,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'intake', ?, ?, ?)`,
  ).run(
    input.id,
    input.publicId,
    input.workspaceId,
    input.org,
    input.contactName,
    input.contactEmail,
    input.target,
    input.targetKind,
    input.scope,
    input.dataSensitivity,
    input.timeline,
    input.budgetBand,
    input.consent,
    input.source,
    input.honeypot,
    input.qualificationJson,
    input.createdAt,
    input.createdAt,
  );
  return requestById(db, input.id) as PilotRequestRow;
}

export function requestById(db: DatabaseSync, id: string): PilotRequestRow | undefined {
  const row = db.prepare("SELECT * FROM pilot_requests WHERE id = ?").get(id) as Row | undefined;
  return row ? toRequest(row) : undefined;
}

export function requestByPublicId(db: DatabaseSync, publicId: string): PilotRequestRow | undefined {
  const row = db.prepare("SELECT * FROM pilot_requests WHERE public_id = ?").get(publicId) as Row | undefined;
  return row ? toRequest(row) : undefined;
}

/** The request a previously seen Idempotency-Key already produced, if any. */
export function requestByIdempotencyKey(
  db: DatabaseSync,
  workspaceId: string,
  keyHash: string,
): PilotRequestRow | undefined {
  const row = db
    .prepare(
      `SELECT r.* FROM pilot_intake_idempotency i
         JOIN pilot_requests r ON r.id = i.request_id
        WHERE i.workspace_id = ? AND i.key_hash = ?`,
    )
    .get(workspaceId, keyHash) as Row | undefined;
  return row ? toRequest(row) : undefined;
}

export interface RecordIntakeInput extends NewRequestInput {
  /** SHA-256 of the caller's Idempotency-Key, or null when the header was absent. */
  idempotencyKeyHash: string | null;
  eventActor: string;
  eventDetail: Record<string, unknown>;
}

/**
 * Store one intake, its audit row and (when supplied) its idempotency marker in
 * a single transaction. A replay finds the marker and returns the original row
 * with `created: false`: the request, its event and its marker are never written
 * twice, even if two callers race with the same key.
 */
export function recordIntake(
  db: DatabaseSync,
  input: RecordIntakeInput,
): { request: PilotRequestRow; created: boolean } {
  return immediate(db, () => {
    if (input.idempotencyKeyHash) {
      const existing = requestByIdempotencyKey(db, input.workspaceId, input.idempotencyKeyHash);
      if (existing) return { request: existing, created: false };
    }

    insertRequest(db, input);
    appendEvent(db, {
      requestId: input.id,
      type: "intake.received",
      detail: input.eventDetail,
      actor: input.eventActor,
      createdAt: input.createdAt,
    });
    if (input.idempotencyKeyHash) {
      db.prepare(
        `INSERT INTO pilot_intake_idempotency (workspace_id, key_hash, request_id, created_at)
         VALUES (?, ?, ?, ?)`,
      ).run(input.workspaceId, input.idempotencyKeyHash, input.id, input.createdAt);
    }

    return { request: requestById(db, input.id) as PilotRequestRow, created: true };
  });
}

/** The stable position of a row in the admin queue: newest first, rowid breaks ties. */
export interface RequestCursor {
  createdAt: string;
  rowid: number;
}

export interface ListRequestsOptions {
  workspaceId: string;
  stage?: PilotStage;
  band?: string;
  limit?: number;
  /** Return rows strictly after this position; never an OFFSET scan. */
  cursor?: RequestCursor;
}

export interface RequestPage {
  requests: PilotRequestRow[];
  /** Position of the last row when more rows exist, otherwise null. */
  next: RequestCursor | null;
}

export function listRequests(db: DatabaseSync, options: ListRequestsOptions): RequestPage {
  const where = ["workspace_id = ?"];
  const params: Array<string | number> = [options.workspaceId];
  if (options.stage) {
    where.push("stage = ?");
    params.push(options.stage);
  }
  if (options.band) {
    where.push("json_extract(qualification_json, '$.band') = ?");
    params.push(options.band);
  }
  if (options.cursor) {
    where.push("(created_at < ? OR (created_at = ? AND rowid < ?))");
    params.push(options.cursor.createdAt, options.cursor.createdAt, options.cursor.rowid);
  }
  const clause = where.join(" AND ");
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);

  // One extra row answers "is there a next page?" without a COUNT over the
  // whole filter, so a page costs the same whether the queue holds ten rows or
  // ten million.
  const rows = db
    .prepare(
      `SELECT *, rowid AS _rowid FROM pilot_requests WHERE ${clause}
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...params, limit + 1) as Row[];
  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  return {
    requests: page.map(toRequest),
    next: more && last ? { createdAt: str(last.created_at), rowid: num(last._rowid) } : null,
  };
}

export function approvalForGate(
  db: DatabaseSync,
  requestId: string,
  gate: PilotGate,
): PilotApprovalRow | undefined {
  const row = db
    .prepare("SELECT * FROM pilot_approvals WHERE request_id = ? AND gate = ?")
    .get(requestId, gate) as Row | undefined;
  return row ? toApproval(row) : undefined;
}

export function listApprovals(db: DatabaseSync, requestId: string): PilotApprovalRow[] {
  const rows = db
    .prepare("SELECT * FROM pilot_approvals WHERE request_id = ? ORDER BY decided_at ASC, rowid ASC")
    .all(requestId) as Row[];
  return rows.map(toApproval);
}

/**
 * Record one gate decision. The primary key is (request_id, gate): a second
 * decision for the same gate — including a second approval — is refused rather
 * than overwriting the first, so the audit cannot be rewritten.
 */
export function insertApproval(
  db: DatabaseSync,
  input: {
    requestId: string;
    gate: PilotGate;
    decision: ApprovalDecision;
    approverUserId: string;
    approverEmail: string;
    note: string | null;
    decidedAt: string;
  },
): PilotApprovalRow | undefined {
  try {
    db.prepare(
      `INSERT INTO pilot_approvals (id, request_id, gate, decision, approver_user_id, approver_email, note, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId("pal"),
      input.requestId,
      input.gate,
      input.decision,
      input.approverUserId,
      input.approverEmail,
      input.note,
      input.decidedAt,
    );
  } catch {
    return undefined;
  }
  return approvalForGate(db, input.requestId, input.gate);
}

export function currentProposal(db: DatabaseSync, requestId: string): PilotProposalRow | undefined {
  const row = db
    .prepare("SELECT * FROM pilot_proposals WHERE request_id = ? ORDER BY version DESC LIMIT 1")
    .get(requestId) as Row | undefined;
  return row ? toProposal(row) : undefined;
}

export function proposalById(db: DatabaseSync, requestId: string, id: string): PilotProposalRow | undefined {
  const row = db
    .prepare("SELECT * FROM pilot_proposals WHERE id = ? AND request_id = ?")
    .get(id, requestId) as Row | undefined;
  return row ? toProposal(row) : undefined;
}

export interface ProposalDocumentDraft {
  templateId: string;
  markdown: string;
  sha256: string;
  renderedAt: string;
}

export interface NewProposalInput {
  requestId: string;
  scopeSummary: string;
  priceBand: BudgetBand;
  deliverables: string[];
  exclusions: string[];
  documentRef: string;
  signers: Signer[];
  startDate: string;
  endDate: string;
  acceptanceCriteria: string[];
  createdBy: string;
  createdAt: string;
  /**
   * Build the rendered document once the version is known. The callback runs
   * inside the INSERT transaction, so the number in the document and the number
   * in the row are always the same one and a race cannot produce a mismatch.
   * It is pure: it renders, it never reads or writes the database.
   */
  renderDocument(version: number): ProposalDocumentDraft;
}

export function createProposal(db: DatabaseSync, input: NewProposalInput): PilotProposalRow {
  return immediate(db, () => {
    const versionRow = db
      .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM pilot_proposals WHERE request_id = ?")
      .get(input.requestId) as Row | undefined;
    const version = num(versionRow?.version) + 1;
    const proposalId = newId("ppo");

    // Render before the first write. A refusal throws and the transaction rolls
    // back, so an incomplete proposal can never leave a half-document behind.
    const document = input.renderDocument(version);

    db.prepare(
      `INSERT INTO pilot_proposals (
         id, request_id, version, scope_summary, price_band, deliverables_json, exclusions_json,
         document_ref, status, status_note, signers_json, created_by, created_at, updated_at, sent_at, decided_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      proposalId,
      input.requestId,
      version,
      input.scopeSummary,
      input.priceBand,
      JSON.stringify(input.deliverables),
      JSON.stringify(input.exclusions),
      input.documentRef,
      JSON.stringify(input.signers),
      input.createdBy,
      input.createdAt,
      input.createdAt,
    );

    db.prepare(
      `INSERT INTO pilot_proposal_documents (
         proposal_id, template_id, start_date, end_date, acceptance_criteria_json,
         markdown, sha256, rendered_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      proposalId,
      document.templateId,
      input.startDate,
      input.endDate,
      JSON.stringify(input.acceptanceCriteria),
      document.markdown,
      document.sha256,
      document.renderedAt,
    );

    const row = db
      .prepare("SELECT * FROM pilot_proposals WHERE request_id = ? ORDER BY version DESC LIMIT 1")
      .get(input.requestId) as Row;
    return toProposal(row);
  });
}

/** The stored document for one proposal version, or undefined for a legacy row. */
export function proposalDocument(
  db: DatabaseSync,
  proposalId: string,
): PilotProposalDocumentRow | undefined {
  const row = db
    .prepare("SELECT * FROM pilot_proposal_documents WHERE proposal_id = ?")
    .get(proposalId) as Row | undefined;
  return row ? toProposalDocument(row) : undefined;
}

/**
 * Move a proposal one status forward. `expected` is part of the WHERE clause so
 * `draft -> signed` is impossible even if a caller skips `sent`, and so two
 * concurrent writers cannot both win.
 */
export function updateProposalStatus(
  db: DatabaseSync,
  input: {
    id: string;
    requestId: string;
    expected: ProposalStatus;
    status: ProposalStatus;
    note: string | null;
    at: string;
  },
): PilotProposalRow | undefined {
  const result = db
    .prepare(
      `UPDATE pilot_proposals
          SET status = ?, status_note = ?, updated_at = ?,
              sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END,
              decided_at = CASE WHEN ? IN ('signed','declined') THEN ? ELSE decided_at END
        WHERE id = ? AND request_id = ? AND status = ?`,
    )
    .run(
      input.status,
      input.note,
      input.at,
      input.status,
      input.at,
      input.status,
      input.at,
      input.id,
      input.requestId,
      input.expected,
    );
  if (Number(result.changes) === 0) return undefined;
  return proposalById(db, input.requestId, input.id);
}

export function onboardingFor(db: DatabaseSync, requestId: string): PilotOnboardingRow | undefined {
  const row = db.prepare("SELECT * FROM pilot_onboarding WHERE request_id = ?").get(requestId) as Row | undefined;
  return row ? toOnboarding(row) : undefined;
}

export interface OnboardingPatch {
  kickoffDone?: boolean;
  accessDone?: boolean;
  dataHandlingDone?: boolean;
  successCriteria?: string;
  owner?: string;
}

/**
 * Upsert the checklist. A patch merges with the stored row, so a caller may set
 * one item without resubmitting the others; an explicit value of false is a
 * deliberate un-tick and is honoured.
 */
export function upsertOnboarding(
  db: DatabaseSync,
  requestId: string,
  patch: OnboardingPatch,
  updatedBy: string,
  at: string,
): PilotOnboardingRow {
  const existing = onboardingFor(db, requestId);
  const bit = (next: boolean | undefined, previous: number): number =>
    next === undefined ? previous : next ? 1 : 0;
  const kickoff = bit(patch.kickoffDone, existing?.kickoffDone ?? 0);
  const access = bit(patch.accessDone, existing?.accessDone ?? 0);
  const dataHandling = bit(patch.dataHandlingDone, existing?.dataHandlingDone ?? 0);
  const successCriteria = patch.successCriteria ?? existing?.successCriteria ?? null;
  const owner = patch.owner ?? existing?.owner ?? null;

  db.prepare(
    `INSERT INTO pilot_onboarding (
       request_id, kickoff_done, access_done, data_handling_done, success_criteria, owner, updated_by, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(request_id) DO UPDATE SET
       kickoff_done = excluded.kickoff_done,
       access_done = excluded.access_done,
       data_handling_done = excluded.data_handling_done,
       success_criteria = excluded.success_criteria,
       owner = excluded.owner,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).run(requestId, kickoff, access, dataHandling, successCriteria, owner, updatedBy, at);

  return onboardingFor(db, requestId) as PilotOnboardingRow;
}

export function appendEvent(
  db: DatabaseSync,
  input: {
    requestId: string;
    type: string;
    detail: Record<string, unknown>;
    actor: string;
    createdAt: string;
  },
): void {
  db.prepare(
    "INSERT INTO pilot_events (id, request_id, type, detail_json, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(newId("pev"), input.requestId, input.type, JSON.stringify(input.detail), input.actor, input.createdAt);
}

export function listEvents(db: DatabaseSync, requestId: string, limit = 100): PilotEventRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM pilot_events WHERE request_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?",
    )
    .all(requestId, Math.min(Math.max(limit, 1), 500)) as Row[];
  return rows.map(toEvent);
}

/* -------------------------------------------------------------------------- */
/* Delivery runs                                                              */
/* -------------------------------------------------------------------------- */

export function insertDeliveryRun(
  db: DatabaseSync,
  input: { id: string; requestId: string; owner: string; createdAt: string },
): DeliveryRunRow | undefined {
  try {
    db.prepare(
      `INSERT INTO pilot_delivery_runs (id, request_id, state, owner, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, ?, ?)`,
    ).run(input.id, input.requestId, input.owner, input.createdAt, input.createdAt);
  } catch {
    // The partial unique index is the one-live-run rule. A lost race (or a
    // second create while one is live) is answered as a conflict, not a 500.
    return undefined;
  }
  return deliveryRunById(db, input.requestId, input.id);
}

export function deliveryRunById(
  db: DatabaseSync,
  requestId: string,
  id: string,
): DeliveryRunRow | undefined {
  const row = db
    .prepare("SELECT * FROM pilot_delivery_runs WHERE id = ? AND request_id = ?")
    .get(id, requestId) as Row | undefined;
  return row ? toDeliveryRun(row) : undefined;
}

/** The run the public status page reports: the newest one for the request. */
export function latestDeliveryRun(db: DatabaseSync, requestId: string): DeliveryRunRow | undefined {
  const row = db
    .prepare(
      "SELECT * FROM pilot_delivery_runs WHERE request_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .get(requestId) as Row | undefined;
  return row ? toDeliveryRun(row) : undefined;
}

export function listDeliveryRuns(db: DatabaseSync, requestId: string): DeliveryRunRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM pilot_delivery_runs WHERE request_id = ? ORDER BY created_at DESC, rowid DESC",
    )
    .all(requestId) as Row[];
  return rows.map(toDeliveryRun);
}

export function listDeliveryEvidence(db: DatabaseSync, runId: string): DeliveryEvidenceRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM pilot_delivery_evidence WHERE run_id = ? ORDER BY recorded_at ASC, rowid ASC",
    )
    .all(runId) as Row[];
  return rows.map(toDeliveryEvidence);
}

/**
 * Record the run's one approval decision. The WHERE clause carries the state
 * and the `approval_decision IS NULL` guard, so a second decision - including
 * an approval after a refusal - changes nothing and the caller learns it lost.
 */
export function recordDeliveryApproval(
  db: DatabaseSync,
  input: {
    id: string;
    requestId: string;
    decision: DeliveryApprovalDecision;
    actor: string;
    reason: string;
    at: string;
  },
): DeliveryRunRow | undefined {
  const result = db
    .prepare(
      `UPDATE pilot_delivery_runs
          SET approval_decision = ?, approved_by = ?, approved_at = ?, approval_reason = ?, updated_at = ?
        WHERE id = ? AND request_id = ? AND approval_decision IS NULL
          AND state IN ('queued','blocked')`,
    )
    .run(
      input.decision,
      input.actor,
      input.at,
      input.reason,
      input.at,
      input.id,
      input.requestId,
    );
  if (Number(result.changes) === 0) return undefined;
  return deliveryRunById(db, input.requestId, input.id);
}

export function insertDeliveryEvidence(
  db: DatabaseSync,
  input: {
    id: string;
    runId: string;
    path: string;
    kind: DeliveryEvidenceKind;
    recordedBy: string;
    recordedAt: string;
  },
): DeliveryEvidenceRow | undefined {
  try {
    db.prepare(
      `INSERT INTO pilot_delivery_evidence (id, run_id, path, kind, recorded_by, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(input.id, input.runId, input.path, input.kind, input.recordedBy, input.recordedAt);
  } catch {
    // Either the path is already recorded for this run, or the trigger refused
    // it because the run closed between the route's check and this write.
    return undefined;
  }
  const row = db
    .prepare("SELECT * FROM pilot_delivery_evidence WHERE id = ?")
    .get(input.id) as Row | undefined;
  return row ? toDeliveryEvidence(row) : undefined;
}

export interface DeliveryMoveInput {
  id: string;
  requestId: string;
  from: DeliveryState;
  to: DeliveryState;
  at: string;
  startedAt: string | null;
  endedAt: string | null;
  resumeState: DeliveryResumeState | null;
  blockedReason: string | null;
  outcome: DeliveryOutcome | null;
  reviewNote: string | null;
  evidenceBundlePath: string | null;
}

/**
 * Apply one delivery transition. `from` is in the WHERE clause: if another
 * writer moved the run after the gate read it, nothing changes and the caller
 * gets `undefined` instead of overwriting the newer state. All the fields the
 * target owns are written in the same statement, so a run is never observable
 * in a half-moved shape (for example `review` with a close note but no end).
 */
export function moveDeliveryState(db: DatabaseSync, input: DeliveryMoveInput): DeliveryRunRow | undefined {
  const result = db
    .prepare(
      `UPDATE pilot_delivery_runs
          SET state = ?, updated_at = ?, started_at = ?, ended_at = ?, resume_state = ?,
              blocked_reason = ?, outcome = ?, review_note = ?, evidence_bundle_path = ?
        WHERE id = ? AND request_id = ? AND state = ?`,
    )
    .run(
      input.to,
      input.at,
      input.startedAt,
      input.endedAt,
      input.resumeState,
      input.blockedReason,
      input.outcome,
      input.reviewNote,
      input.evidenceBundlePath,
      input.id,
      input.requestId,
      input.from,
    );
  if (Number(result.changes) === 0) return undefined;
  return deliveryRunById(db, input.requestId, input.id);
}

/**
 * The guarded stage move. `from` is the stage the decision was made against; if
 * another writer moved the row first the UPDATE changes nothing and the caller
 * learns the transition was not applied. The audit event is written in the same
 * transaction as the move.
 */
export function moveStage(
  db: DatabaseSync,
  input: {
    id: string;
    from: PilotStage;
    to: PilotStage;
    at: string;
    actor: string;
    note: string | null;
    detail: Record<string, unknown>;
  },
): PilotRequestRow | undefined {
  return immediate(db, () => {
    const result = db
      .prepare("UPDATE pilot_requests SET stage = ?, updated_at = ? WHERE id = ? AND stage = ?")
      .run(input.to, input.at, input.id, input.from);
    if (Number(result.changes) === 0) return undefined;
    appendEvent(db, {
      requestId: input.id,
      type: "stage.changed",
      detail: {
        from: input.from,
        to: input.to,
        // `reason` is the audit field the brief names; `note` is kept because
        // the existing admin view already exposes it.
        reason: input.note,
        note: input.note,
        ...input.detail,
      },
      actor: input.actor,
      createdAt: input.at,
    });
    return requestById(db, input.id);
  });
}

/**
 * One exported stage transition. The shape is deliberately the audit row's own
 * facts — who, when, from, to, reason — plus the opaque public id. It never
 * carries a contact name, an address, a token or a proposal body.
 */
export interface StageAuditEntry {
  eventId: string;
  requestId: string;
  publicId: string;
  actor: string;
  from: string;
  to: string;
  reason: string | null;
  createdAt: string;
}

function auditDetail(value: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(str(value));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export interface StageAuditOptions {
  workspaceId: string;
  /** Inclusive lower bound, canonical UTC ISO. */
  from: string;
  /** Inclusive upper bound, canonical UTC ISO. */
  to: string;
  /** Ask for `max + 1` and treat the extra row as "range too large". */
  limit: number;
}

export function listStageAudit(db: DatabaseSync, options: StageAuditOptions): StageAuditEntry[] {
  const limit = Math.min(Math.max(options.limit, 1), 100_001);
  const rows = db
    .prepare(
      `SELECT e.id AS event_id, e.request_id, r.public_id, e.actor, e.detail_json, e.created_at
         FROM pilot_events e
         JOIN pilot_requests r ON r.id = e.request_id
        WHERE r.workspace_id = ? AND e.type = 'stage.changed'
          AND e.created_at >= ? AND e.created_at <= ?
        ORDER BY e.created_at ASC, e.id ASC
        LIMIT ?`,
    )
    .all(options.workspaceId, options.from, options.to, limit) as Row[];

  return rows.map((row) => {
    const detail = auditDetail(row.detail_json);
    return {
      eventId: str(row.event_id),
      requestId: str(row.request_id),
      publicId: str(row.public_id),
      actor: str(row.actor),
      from: typeof detail.from === "string" ? detail.from : "",
      to: typeof detail.to === "string" ? detail.to : "",
      reason: nullableStr(detail.reason),
      createdAt: str(row.created_at),
    };
  });
}

/** Closed requests that the given cutoff covers. A read; it deletes nothing. */
export function countRetentionCandidates(db: DatabaseSync, workspaceId: string, cutoff: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total FROM pilot_requests
        WHERE workspace_id = ? AND stage = 'closed' AND updated_at < ?`,
    )
    .get(workspaceId, cutoff) as Row | undefined;
  return num(row?.total);
}

export interface PurgeRetentionInput {
  workspaceId: string;
  cutoff: string;
  actor: string;
  at: string;
  /** The most rows this call may remove; the caller repeats until none remain. */
  limit: number;
}

/**
 * Delete one bounded batch of closed requests at or before `cutoff`. The rows,
 * their proposals, approvals, checklist and audit cascade; the run row that
 * records the deletion does not. `runId` is null when nothing was eligible.
 */
export function purgeRetention(
  db: DatabaseSync,
  input: PurgeRetentionInput,
): { deleted: number; runId: string | null } {
  return immediate(db, () => {
    const limit = Math.min(Math.max(input.limit, 1), 500);
    const ids = db
      .prepare(
        `SELECT id FROM pilot_requests
          WHERE workspace_id = ? AND stage = 'closed' AND updated_at < ?
          ORDER BY updated_at ASC, id ASC
          LIMIT ?`,
      )
      .all(input.workspaceId, input.cutoff, limit) as Row[];
    if (ids.length === 0) return { deleted: 0, runId: null };

    const placeholders = ids.map(() => "?").join(", ");
    const result = db
      .prepare(
        `DELETE FROM pilot_requests
          WHERE id IN (${placeholders}) AND workspace_id = ? AND stage = 'closed' AND updated_at < ?`,
      )
      .run(...ids.map((row) => str(row.id)), input.workspaceId, input.cutoff);
    const deleted = Number(result.changes);
    if (deleted === 0) return { deleted: 0, runId: null };

    const runId = newId("prr");
    db.prepare(
      `INSERT INTO pilot_retention_runs (id, workspace_id, cutoff, deleted, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(runId, input.workspaceId, input.cutoff, deleted, input.actor, input.at);
    return { deleted, runId };
  });
}

/* -------------------------------------------------------------------------- */
/* Metrics                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Raw counters for the metrics endpoint. Every query is scoped to one workspace
 * and returns only a label plus a count; no row, id or contact field leaves this
 * function. The route assembles the stable response shape in `metrics.ts`.
 */
export interface PilotMetricGroups {
  requestsByStage: Array<{ key: string; total: number }>;
  requestsByBand: Array<{ key: string; total: number }>;
  transitionsByRole: Array<{ key: string; total: number }>;
  deliveryRunsByState: Array<{ key: string; total: number }>;
  gateRefusals: number;
}

export function collectPilotMetricGroups(db: DatabaseSync, workspaceId: string): PilotMetricGroups {
  const requestRows = db
    .prepare("SELECT stage AS key, COUNT(*) AS total FROM pilot_requests WHERE workspace_id = ? GROUP BY stage")
    .all(workspaceId) as Row[];
  const bandRows = db
    .prepare(
      `SELECT json_extract(qualification_json, '$.band') AS key, COUNT(*) AS total
         FROM pilot_requests WHERE workspace_id = ? GROUP BY key`,
    )
    .all(workspaceId) as Row[];
  const roleRows = db
    .prepare(
      `SELECT COALESCE(json_extract(e.detail_json, '$.role'), m.role, 'unknown') AS key,
              COUNT(*) AS total
         FROM pilot_events e
         JOIN pilot_requests r ON r.id = e.request_id
         LEFT JOIN workspace_members m
           ON m.workspace_id = r.workspace_id AND m.user_id = e.actor
        WHERE r.workspace_id = ? AND e.type = 'stage.changed'
        GROUP BY key`,
    )
    .all(workspaceId) as Row[];
  const deliveryRows = db
    .prepare(
      `SELECT d.state AS key, COUNT(*) AS total
         FROM pilot_delivery_runs d
         JOIN pilot_requests r ON r.id = d.request_id
        WHERE r.workspace_id = ?
        GROUP BY d.state`,
    )
    .all(workspaceId) as Row[];
  const refusalRow = db
    .prepare(
      `SELECT COUNT(*) AS total
         FROM pilot_approvals a
         JOIN pilot_requests r ON r.id = a.request_id
        WHERE r.workspace_id = ? AND a.decision = 'refused'`,
    )
    .get(workspaceId) as Row | undefined;

  const pairs = (rows: Row[]): Array<{ key: string; total: number }> =>
    rows
      .filter((row) => typeof row.key === "string" && row.key.length > 0)
      .map((row) => ({ key: str(row.key), total: num(row.total) }));

  return {
    requestsByStage: pairs(requestRows),
    requestsByBand: pairs(bandRows),
    transitionsByRole: pairs(roleRows),
    deliveryRunsByState: pairs(deliveryRows),
    gateRefusals: num(refusalRow?.total),
  };
}

