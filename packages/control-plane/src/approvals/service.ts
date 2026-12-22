/**
 * S2 / canonical approval service: intake, truthful listing (stale rows are
 * expired before they are reported), idempotent decisions that fail closed,
 * deny-wins, expiry, step-up hooks, cancellation, append-only audit and
 * tamper-evident record digests.
 *
 * A decision is signed with the workspace Ed25519 key over the canonical form
 * of `{approvalId, decision, decidedAt, decidedBy, tool, action, target,
 * actionHash}`, so a verifier can prove which action was approved by whom and
 * that the action never changed between request and decision. The legacy
 * `status` column keeps its historical wire values (`refused`, `expired_unowned`)
 * while the canonical UN4 status (`denied`, `expired`, `cancelled`) is exposed
 * alongside it.
 */

import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import type { AppContext } from "../http/context.ts";
import { ApiError, badRequest, conflict, forbidden, gone, notFound } from "../http/errors.ts";
import { canonicalizeJcs, newId, randomToken, safeEqual, sha256Hex, signCanonical } from "../lib/crypto.ts";
import type {
  ApprovalVoteRow,
  ApprovalNotify,
  ApprovalRow,
  ApprovalStatus,
  CanonicalApprovalStatus,
  NotifyStatus,
  Role,
} from "../types.ts";
import { ROLE_RANK } from "../types.ts";
import { getOrCreateKey, loadPrivateKey } from "../policies/keys.ts";
import { redactSecrets, redactText } from "./redact.ts";
import {
  quorumStateOf,
  validateQuorumConfig,
  type ApprovalQuorumConfig,
  type QuorumState,
} from "./quorum.ts";
import {
  verifyVoteTicket,
  type S2ApprovalTicket,
  type VerifiedVoteTicket,
  type VoteTicketReason,
} from "./ticket.ts";
import { assertTotpStepUp, TOTP_STEP_UP_METHOD, totpStepUpRefused } from "./totp-stepup.ts";
import {
  ApprovalStepUpLockout,
  approvalStepUpLockoutError,
  createApprovalStepUpLockout,
  isApprovalStepUpProofFailure,
} from "./stepup-lockout.ts";

export const APPROVAL_KINDS = [
  "tool_action",
  "spend",
  "mail_send",
  "release",
  "policy_override",
  "data_export",
  "other",
] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const APPROVAL_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type ApprovalRiskLevel = (typeof APPROVAL_RISK_LEVELS)[number];

export const APPROVAL_REQUESTER_KINDS = ["agent", "avatar", "user", "module"] as const;

export interface ApprovalRequesterDto {
  id: string;
  kind: string;
  label?: string;
}

export interface ApprovalResourceDto {
  summary: string;
  diffRef: string | null;
  contextRef: string | null;
}

export interface ApprovalStepUpDto {
  required: boolean;
  methods: string[];
}

export interface ApprovalDecisionDto {
  outcome: "approve" | "deny";
  decidedBy: string;
  decidedAt: string;
  reason: string | null;
  idempotencyKey: string;
  stepUp: { verified: boolean; method: string | null; proofDigest: string | null } | null;
  signature: string | null;
}

export interface ApprovalVoteDto {
  approverId: string;
  decision: "approve" | "deny";
  note: string | null;
  votedAt: string;
  /** Ring key fingerprint that verified the vote's ticket; null without a ring. */
  approverKeyFingerprint: string | null;
  /** S2 ticket format version; null when no ticket was verified. */
  ticketVersion: string | null;
  /** Whether the vote carried a verified step-up proof; null when none was recorded. */
  stepUpVerified: boolean | null;
}

export interface ApprovalCancellationDto {
  cancelledBy: string;
  cancelledAt: string;
  reason: string | null;
  idempotencyKey: string;
}
import { expireApprovalsAndWakeWaits, wakeApprovalWaits } from "../automations/store.ts";

export interface ApprovalDto {
  id: string;
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  input: unknown;
  hostDigest: string;
  ruleId: string | null;
  ttlSeconds: number;
  requestedAt: string;
  expiresAt: string;
  status: ApprovalStatus;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  decisionSignature: string | null;
  secondsRemaining: number;
  assigneeUserId: string | null;
  assigneeRole: string | null;
  notify: ApprovalNotify;
  notifyStatus: NotifyStatus | null;
  notifyReason: string | null;
  // Canonical UN4 fields
  kind: string;
  riskLevel: string;
  canonicalStatus: CanonicalApprovalStatus;
  requester: ApprovalRequesterDto;
  resource: ApprovalResourceDto;
  stepUp: ApprovalStepUpDto;
  decision: ApprovalDecisionDto | null;
  cancelled: ApprovalCancellationDto | null;
  auditRef: string | null;
  receiptRef: string | null;
  /**
   * Compare-and-set version of this record: the value a client observed and
   * echoes back as `baseVersion` when deciding. Deterministic over the
   * persisted state (see `approvalVersion`); it changes on every decision,
   * denial, cancellation and quorum vote.
   */
  version: string;
  /** m-of-n quorum progress; null on the historic single-approver path. */
  quorum: QuorumState | null;
  /** Persisted votes, oldest first; empty on the single-approver path. */
  votes: ApprovalVoteDto[];
}

const MAX_TTL_SECONDS = 3600;
const ASSIGNABLE_ROLES: readonly Role[] = ["approver", "admin", "owner"];

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

function parseStepUpJson(json: string | null): ApprovalDecisionDto["stepUp"] {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    return {
      verified: parsed.verified === true,
      method: typeof parsed.method === "string" ? parsed.method : null,
      proofDigest: typeof parsed.proofDigest === "string" ? parsed.proofDigest : null,
    };
  } catch {
    return null;
  }
}

export function canonicalStatusOf(row: ApprovalRow): CanonicalApprovalStatus {
  if (row.cancelledAt) return "cancelled";
  if (row.status === "refused") return "denied";
  if (row.status === "expired" || row.status === "expired_unowned") return "expired";
  return row.status;
}

export function secondsRemaining(row: ApprovalRow, now: Date): number {
  if (row.status !== "pending") return 0;
  const remaining = Math.floor((Date.parse(row.expiresAt) - now.getTime()) / 1000);
  return remaining > 0 ? remaining : 0;
}

export function toApprovalDto(row: ApprovalRow, now: Date, votes: readonly ApprovalVoteRow[] = []): ApprovalDto {
  const canonicalStatus = canonicalStatusOf(row);
  const quorumConfig = quorumOf(row);
  const quorum = quorumConfig ? quorumStateOf(quorumConfig, votes) : null;
  const stepUp = parseStepUpJson(row.decisionStepUpJson ?? null);
  const decision: ApprovalDecisionDto | null = row.decidedAt
    ? {
        outcome: row.status === "approved" ? "approve" : "deny",
        decidedBy: row.decidedBy ?? "",
        decidedAt: row.decidedAt,
        reason: row.decisionNote,
        idempotencyKey: row.decisionIdempotencyKey ?? "",
        stepUp,
        signature: row.decisionSignature,
      }
    : null;
  const cancelled: ApprovalCancellationDto | null = row.cancelledAt
    ? {
        cancelledBy: row.cancelledBy ?? "",
        cancelledAt: row.cancelledAt,
        reason: row.cancelReason ?? null,
        idempotencyKey: row.cancelIdempotencyKey ?? "",
      }
    : null;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    tool: row.tool,
    action: row.action,
    target: row.target,
    input: parseJson(row.inputJson),
    hostDigest: row.hostDigest,
    ruleId: row.ruleId,
    ttlSeconds: row.ttlSeconds,
    requestedAt: row.requestedAt,
    expiresAt: row.expiresAt,
    status: row.status,
    decidedAt: row.decidedAt,
    decidedBy: row.decidedBy,
    decisionNote: row.decisionNote,
    decisionSignature: row.decisionSignature,
    secondsRemaining: secondsRemaining(row, now),
    assigneeUserId: row.assigneeUserId,
    assigneeRole: row.assigneeRole,
    notify: row.notify,
    notifyStatus: row.notifyStatus,
    notifyReason: row.notifyReason,
    kind: row.kind ?? "tool_action",
    riskLevel: row.riskLevel ?? "medium",
    canonicalStatus,
    requester: {
      id: row.requestedBy ?? "unknown",
      kind: row.requesterKind ?? "agent",
      ...(row.requesterLabel ? { label: row.requesterLabel } : {}),
    },
    resource: {
      summary: row.resourceSummary ?? `${row.action} ${row.target}`.trim(),
      diffRef: row.diffRef ?? null,
      contextRef: row.contextRef ?? null,
    },
    stepUp: { required: row.stepUpRequired === true, methods: row.stepUpMethods ?? [] },
    decision,
    cancelled,
    auditRef: row.auditRef ?? null,
    receiptRef: row.receiptRef ?? null,
    version: approvalVersion(row, votes),
    quorum,
    votes: votes.map((vote) => ({
      approverId: vote.approverId,
      decision: vote.decision,
      note: vote.note,
      votedAt: vote.votedAt,
      approverKeyFingerprint: vote.approverKeyFingerprint,
      ticketVersion: vote.ticketVersion,
      stepUpVerified: parseStepUpJson(vote.stepUpJson ?? null)?.verified ?? null,
    })),
  };
}

/** The record's stored m-of-n policy, or null for the single-approver path. */
export function quorumOf(row: ApprovalRow): ApprovalQuorumConfig | null {
  if (row.quorumM === null || row.quorumM === undefined) return null;
  if (row.quorumN === null || row.quorumN === undefined) return null;
  return { m: row.quorumM, n: row.quorumN };
}

/** Bind a decision to the exact action it was requested for. */
export function actionHashOf(action: { tool: string; action: string; target: string; input: unknown }): string {
  return sha256Hex(
    canonicalizeJcs({
      tool: action.tool,
      action: action.action,
      target: action.target,
      input: action.input ?? null,
    }),
  );
}

/** Tamper-evident digest over every mutable field of an approval row. */
export function approvalRecordDigest(row: ApprovalRow): string {
  return sha256Hex(
    canonicalizeJcs({
      id: row.id,
      workspaceId: row.workspaceId,
      tool: row.tool,
      action: row.action,
      target: row.target,
      inputJson: row.inputJson,
      hostDigest: row.hostDigest,
      ruleId: row.ruleId,
      ttlSeconds: row.ttlSeconds,
      requestedAt: row.requestedAt,
      expiresAt: row.expiresAt,
      status: row.status,
      decidedAt: row.decidedAt,
      decidedBy: row.decidedBy,
      decisionNote: row.decisionNote,
      decisionSignature: row.decisionSignature,
      decisionTicketJson: row.decisionTicketJson,
      requestedBy: row.requestedBy,
      assigneeUserId: row.assigneeUserId,
      assigneeRole: row.assigneeRole,
      notify: row.notify,
      kind: row.kind,
      riskLevel: row.riskLevel,
      resourceSummary: row.resourceSummary,
      diffRef: row.diffRef,
      contextRef: row.contextRef,
      requesterKind: row.requesterKind,
      requesterLabel: row.requesterLabel,
      stepUpRequired: row.stepUpRequired,
      stepUpMethods: row.stepUpMethods,
      decisionIdempotencyKey: row.decisionIdempotencyKey,
      decisionStepUpJson: row.decisionStepUpJson,
      cancelledAt: row.cancelledAt,
      cancelledBy: row.cancelledBy,
      cancelReason: row.cancelReason,
      cancelIdempotencyKey: row.cancelIdempotencyKey,
      auditRef: row.auditRef,
      receiptRef: row.receiptRef,
    }),
  );
}

/**
 * The compare-and-set `version` a client observed and echoes back as
 * `baseVersion` when deciding.
 *
 * Definition (RFC 8785 JCS, SHA-256 hex):
 *
 *   sha256(JCS({
 *     v: 1,
 *     record: approvalRecordDigest(row),
 *     votes: [{ id, approverId, decision, votedAt, signature, idempotencyKey }],
 *   }))
 *
 * `approvalRecordDigest` covers every mutable approval column (status,
 * decision fields, cancellation fields, audit/receipt refs, ...), so an
 * approve, deny or cancel always changes the version. Votes are hashed in
 * ledger order, so appending a quorum vote changes it too. Columns outside the
 * record digest (`quorum_m`/`quorum_n`, notification delivery status) do not
 * affect it, and neither does time (`secondsRemaining` is not hashed):
 * identical persisted state yields the identical version.
 */
export function approvalVersion(row: ApprovalRow, votes: readonly ApprovalVoteRow[] = []): string {
  return sha256Hex(
    canonicalizeJcs({
      v: 1,
      record: approvalRecordDigest(row),
      votes: votes.map((vote) => ({
        id: vote.id,
        approverId: vote.approverId,
        decision: vote.decision,
        votedAt: vote.votedAt,
        signature: vote.signature,
        idempotencyKey: vote.idempotencyKey,
      })),
    }),
  );
}

/** Accept `sha256:<hex>` or bare hex; reject anything that is not 32 bytes. */
function normalizeDigest(raw: string): string {
  const value = raw.trim().toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw badRequest('Field "hostDigest" must be a hex SHA-256 digest');
  }
  return value;
}

export interface CreateApprovalInput {
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  input: unknown;
  hostDigest: string;
  ruleId?: string | null;
  ttlSeconds?: number | null;
  requestedBy?: string | null;
  assigneeUserId?: string | null;
  assigneeRole?: string | null;
  notify?: ApprovalNotify;
  kind?: string;
  riskLevel?: string;
  resourceSummary?: string | null;
  diffRef?: string | null;
  contextRef?: string | null;
  requesterKind?: string;
  requesterLabel?: string | null;
  stepUp?: boolean | { required?: boolean; methods?: string[] } | null;
  quorum?: ApprovalQuorumConfig | null;
}

/**
 * Create a pending approval. `hostDigest` is the requester's claim about the
 * host attestation; it is recomputed from the canonical action input so a
 * forged digest cannot bind an approval to different arguments.
 */
export function createApproval(
  repo: Repository,
  config: AppConfig,
  input: CreateApprovalInput,
  now: Date,
): ApprovalRow {
  if (input.input === undefined) throw badRequest('Field "input" is required');
  const claimed = normalizeDigest(input.hostDigest);
  const derived = sha256Hex(canonicalizeJcs(input.input));
  if (!safeEqual(claimed, derived)) {
    throw badRequest('Field "hostDigest" does not match the canonical hash of "input"', {
      expectedHostDigest: derived,
    });
  }

  let ttlSeconds = config.approvalTtlSeconds;
  if (input.ttlSeconds !== undefined && input.ttlSeconds !== null) {
    if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 1 || input.ttlSeconds > MAX_TTL_SECONDS) {
      throw badRequest(`Field "ttlSeconds" must be an integer between 1 and ${MAX_TTL_SECONDS}`);
    }
    ttlSeconds = input.ttlSeconds;
  }

  const requestedAt = now.toISOString();
  const assigneeUserId = input.assigneeUserId ?? null;
  if (assigneeUserId && !repo.memberRole(input.workspaceId, assigneeUserId)) {
    throw badRequest('Field "assigneeUserId" must be a member of this workspace');
  }
  const assigneeRole = input.assigneeRole ?? null;
  if (assigneeRole && !ASSIGNABLE_ROLES.includes(assigneeRole as Role)) {
    throw badRequest(`Field "assigneeRole" must be one of ${ASSIGNABLE_ROLES.join(", ")}`);
  }
  const notify = input.notify ?? "none";

  const kind = input.kind ?? "tool_action";
  if (!(APPROVAL_KINDS as readonly string[]).includes(kind)) {
    throw badRequest(`Field "kind" must be one of ${APPROVAL_KINDS.join(", ")}`);
  }
  const riskLevel = input.riskLevel ?? "medium";
  if (!(APPROVAL_RISK_LEVELS as readonly string[]).includes(riskLevel)) {
    throw badRequest(`Field "riskLevel" must be one of ${APPROVAL_RISK_LEVELS.join(", ")}`);
  }
  const requesterKind = input.requesterKind ?? "agent";
  if (!(APPROVAL_REQUESTER_KINDS as readonly string[]).includes(requesterKind)) {
    throw badRequest(`Field "requesterKind" must be one of ${APPROVAL_REQUESTER_KINDS.join(", ")}`);
  }
  const stepUpRaw = input.stepUp;
  const stepUpRequired = typeof stepUpRaw === "boolean" ? stepUpRaw : Boolean(stepUpRaw?.required);
  const methodsRaw = typeof stepUpRaw === "object" && stepUpRaw !== null ? stepUpRaw.methods : undefined;
  const stepUpMethods = Array.isArray(methodsRaw)
    ? methodsRaw.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
    : stepUpRequired
      ? ["webauthn"]
      : [];
  if (stepUpRequired && stepUpMethods.length === 0) {
    throw badRequest('Field "stepUp.methods" must name at least one method when step-up is required');
  }
  // Malformed quorum is refused at intake, never silently downgraded to the
  // single-approver path.
  const quorum = input.quorum ?? null;
  const invalidQuorum = validateQuorumConfig(quorum);
  if (invalidQuorum) {
    throw badRequest(`Field "quorum" is invalid: ${invalidQuorum}`, { reason: invalidQuorum });
  }

  const created = repo.createApproval({
    id: newId("apr"),
    workspaceId: input.workspaceId,
    tool: input.tool,
    action: input.action,
    target: input.target,
    inputJson: JSON.stringify(input.input),
    hostDigest: derived,
    ruleId: input.ruleId ?? null,
    ttlSeconds,
    requestedAt,
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
    requestedBy: input.requestedBy ?? null,
    assigneeUserId,
    assigneeRole,
    notify,
    kind,
    riskLevel,
    resourceSummary: input.resourceSummary ?? `${input.action} ${input.target}`.trim(),
    diffRef: input.diffRef ?? null,
    contextRef: input.contextRef ?? null,
    requesterKind,
    requesterLabel: input.requesterLabel ?? null,
    stepUpRequired,
    stepUpMethods,
    quorumM: quorum?.m ?? null,
    quorumN: quorum?.n ?? null,
  });
  const digest = approvalRecordDigest(created);
  repo.setApprovalDigest(created.id, digest);
  return repo.approvalById(created.id) as ApprovalRow;
}

/**
 * Who may decide this approval. A routed approval is not a free-for-all: the
 * named person decides, or an admin/owner steps in so the request can never
 * become undecidable when the assignee leaves. A role assignment is a floor.
 */
export function assertMayDecide(row: ApprovalRow, identity: { userId: string }, role: Role): void {
  if (row.assigneeUserId) {
    if (row.assigneeUserId === identity.userId) return;
    if (ROLE_RANK[role] >= ROLE_RANK.admin) return;
    throw forbidden("This approval is routed to another person");
  }
  if (row.assigneeRole) {
    const required = row.assigneeRole as Role;
    const rank = ROLE_RANK[required] ?? 0;
    if (ROLE_RANK[role] < rank) {
      throw forbidden(`This approval is routed to ${required} or higher (you are ${role})`);
    }
  }
}

/** Expire stale rows first so the reported status is the truth, then list. */
export function listApprovals(
  repo: Repository,
  workspaceId: string,
  opts: { status?: ApprovalStatus | CanonicalApprovalStatus; kind?: string; limit?: number },
  now: Date,
): ApprovalRow[] {
  expireApprovalsAndWakeWaits(repo, now.toISOString());
  const rawStatus = opts.status;
  if (rawStatus === "denied") {
    return repo.listApprovals(workspaceId, { status: "refused", kind: opts.kind, cancelled: false, limit: opts.limit });
  }
  if (rawStatus === "cancelled") {
    return repo.listApprovals(workspaceId, { status: "refused", kind: opts.kind, cancelled: true, limit: opts.limit });
  }
  if (rawStatus === "expired") {
    const expired = repo.listApprovals(workspaceId, { status: "expired", kind: opts.kind, limit: opts.limit });
    const unowned = repo.listApprovals(workspaceId, { status: "expired_unowned", kind: opts.kind, limit: opts.limit });
    return [...expired, ...unowned].sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1));
  }
  return repo.listApprovals(workspaceId, {
    status: rawStatus as ApprovalStatus | undefined,
    kind: opts.kind,
    cancelled: rawStatus === "refused" ? false : undefined,
    limit: opts.limit,
  });
}

export interface StepUpProof {
  method: string;
  proof: string;
}

export interface StepUpVerifyInput {
  approval: ApprovalRow;
  proof: StepUpProof;
  deciderId: string;
  now: Date;
}

/**
 * Pluggable step-up proof verifier, injected on the approval decision path.
 *
 * The contract is deliberately narrow: a verifier receives the approval, the
 * claimed `{ method, proof }` and the decider, and returns `true` only when the
 * proof is valid for this approval and this decider. Anything else — a throw,
 * a rejected promise, a non-boolean — is a refusal, never a pass.
 *
 * Deployments plug WebAuthn/signed-ticket verification in here. When one is
 * injected the server requires its verdict in addition to the session step-up
 * timestamp. Without an injected verifier a `totp` proof is checked by the
 * built-in RFC 6238 verifier (`./totp-stepup.ts`); every other method keeps the
 * historical presence/shape check below, which is not a second factor.
 */
export type StepUpVerifier = (input: StepUpVerifyInput) => boolean | Promise<boolean>;

/** Historical fallback for non-TOTP methods: listed and at least 8 chars. */
export const defaultStepUpVerifier: StepUpVerifier = ({ approval, proof }) => {
  if (!approval.stepUpRequired) return true;
  if (!proof || typeof proof.method !== "string" || typeof proof.proof !== "string") return false;
  if (!(approval.stepUpMethods ?? []).includes(proof.method)) return false;
  return proof.proof.trim().length >= 8;
};

export interface DecideApprovalInput {
  approvalId: string;
  decision: "approve" | "refuse" | "deny";
  note?: string | null;
  reason?: string | null;
  idempotencyKey?: string | null;
  stepUp?: StepUpProof | null;
  /** S2 ticket for this approver; required on an approve vote once a ring is configured. */
  ticket?: S2ApprovalTicket | null;
  /**
   * Optional compare-and-set precondition: the `version` the client observed.
   * Absent/null keeps the historic behaviour. A supplied value must equal the
   * record's version at decision time or the request is a 409
   * `approval_changed` with zero mutation.
   */
  baseVersion?: string | null;
  decidedBy: string;
}

/** `baseVersion` is optional, but when present it must be a non-empty string. */
function normalizeBaseVersion(raw: string | null | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw badRequest('Field "baseVersion" must be a non-empty string');
  }
  return raw;
}

function approvalChanged(row: ApprovalRow, votes: readonly ApprovalVoteRow[]): ApiError {
  return new ApiError(409, "approval_changed", "The approval changed since it was read", {
    reason: "approval_changed",
    approvalId: row.id,
    currentVersion: approvalVersion(row, votes),
  });
}

/** Compare a supplied precondition with the state this request has already read. */
function assertBaseVersion(
  baseVersion: string | undefined,
  row: ApprovalRow,
  votes: readonly ApprovalVoteRow[],
): void {
  if (baseVersion === undefined) return;
  if (baseVersion !== approvalVersion(row, votes)) throw approvalChanged(row, votes);
}

/**
 * The authoritative precondition check: re-read the record and its vote ledger
 * from SQLite. Callers run this as the first statement of the write
 * transaction (BEGIN IMMEDIATE), so no await and no other writer can interleave
 * between the check and the mutation.
 */
function assertBaseVersionCurrent(
  repo: Repository,
  approvalId: string,
  baseVersion: string | undefined,
): void {
  if (baseVersion === undefined) return;
  const row = repo.approvalById(approvalId);
  if (!row) throw notFound("Approval not found");
  assertBaseVersion(baseVersion, row, repo.approvalVotes(approvalId));
}

/** One stable error shape for every refused quorum vote ticket. */
function voteTicketRejected(reason: VoteTicketReason): ApiError {
  return new ApiError(403, "vote_ticket_rejected", "The quorum vote ticket was rejected", { reason });
}

/**
 * The nonce ledger check runs inside the inserting transaction: a ticket that
 * already counted in any vote (this approval or another) is a replay.
 */
function assertTicketNotReplayed(
  repo: Repository,
  vote: { ticketNonce: string | null },
): void {
  if (vote.ticketNonce && repo.approvalVoteByTicketNonce(vote.ticketNonce)) {
    throw voteTicketRejected("ticket_replayed");
  }
}

export type DecideOutcome =
  | { kind: "decided"; approval: ApprovalRow; idempotent: boolean }
  | { kind: "quorum_pending"; approval: ApprovalRow; quorum: QuorumState; idempotent: boolean }
  | { kind: "expired"; approval: ApprovalRow };

/**
 * Decide an approval inside its window. Unknown id is 404, a closed window is
 * 410 (the row is marked expired first), an already decided row is 409 unless
 * the same decider replays the same idempotency key (returns the prior result
 * with `idempotent: true`), and a deployment without a master key is 503 —
 * never an unsigned decision. A deny decision is final (deny wins).
 */
export async function decideApproval(
  repo: Repository,
  config: AppConfig,
  input: DecideApprovalInput,
  now: Date,
  opts: {
    verifyStepUp?: StepUpVerifier;
    stepUpAlreadyVerified?: boolean;
    /** Shared per-user step-up lockout; a repo-backed one is built when absent. */
    stepUpLockout?: ApprovalStepUpLockout;
  } = {},
): Promise<DecideOutcome> {
  const existing = repo.approvalById(input.approvalId);
  if (!existing) throw notFound("Approval not found");
  const baseVersion = normalizeBaseVersion(input.baseVersion);

  const nowIso = now.toISOString();
  expireApprovalsAndWakeWaits(repo, nowIso);
  const row = repo.approvalById(input.approvalId);
  if (!row) throw notFound("Approval not found");

  if (row.status === "expired" || row.status === "expired_unowned" || Date.parse(row.expiresAt) <= now.getTime()) {
    expireApprovalsAndWakeWaits(repo, nowIso);
    return { kind: "expired", approval: repo.approvalById(input.approvalId) as ApprovalRow };
  }

  const outcome: "approve" | "deny" = input.decision === "approve" ? "approve" : "deny";
  const stepUpLockout = opts.stepUpLockout ?? createApprovalStepUpLockout(config, repo);
  // Check the per-user approval step-up budget before any proof is verified (or
  // any vote/decision is written). A locked caller is refused even with a
  // correct code; deny is safe and is never checked or blocked here.
  if (outcome === "approve") {
    const verdict = stepUpLockout.check(input.decidedBy, now.getTime());
    if (verdict.locked) throw approvalStepUpLockoutError(verdict);
  }
  const idempotencyKey = (input.idempotencyKey ?? "").trim() || newId("dec");
  const quorum = quorumOf(row);
  if (row.status !== "pending") {
    const priorKey = row.decisionIdempotencyKey ?? null;
    if (
      priorKey === idempotencyKey &&
      row.decidedBy === input.decidedBy &&
      ((outcome === "approve" && row.status === "approved") ||
        (outcome === "deny" && row.status === "refused" && !row.cancelledAt))
    ) {
      return { kind: "decided", approval: row, idempotent: true };
    }
    // A quorum voter replaying the key their vote was recorded with stays
    // idempotent even after another approver completed the quorum. Their vote
    // is already in the ledger: it must never 409, and it must never count
    // twice (the count is derived from that same ledger).
    if (
      quorum &&
      repo
        .approvalVotes(row.id)
        .some((vote) => vote.approverId === input.decidedBy && vote.idempotencyKey === idempotencyKey)
    ) {
      return { kind: "decided", approval: row, idempotent: true };
    }
    // Only a genuine new application is gated: a replay of the request that
    // produced this state stayed idempotent above. A stale precondition is
    // more truthful than the generic "already decided" conflict.
    assertBaseVersion(baseVersion, row, repo.approvalVotes(row.id));
    if (row.cancelledAt) throw conflict("Approval is already cancelled");
    if (row.status === "refused") {
      throw conflict(
        outcome === "approve" ? "Approval was denied; a deny decision is final" : "Approval is already denied",
      );
    }
    if (row.status === "approved") throw conflict("Approval is already approved");
    throw conflict(`Approval is already ${row.status}`);
  }

  // m-of-n quorum: an approve is a persisted vote and the record stays pending
  // until `m` distinct approvers have voted. A deny always finalizes (deny
  // wins). Everything is read from SQLite, so a restart cannot lose progress
  // and a replayed/duplicate vote can never count twice.
  let quorumFinalize = true;
  let priorVotes: ApprovalVoteRow[] = [];
  let verifiedVoteTicket: VerifiedVoteTicket | null = null;
  if (quorum) {
    const invalidQuorum = validateQuorumConfig(quorum);
    if (invalidQuorum) {
      throw new ApiError(409, "invalid_quorum", `Approval carries an invalid quorum: ${invalidQuorum}`, {
        reason: invalidQuorum,
      });
    }
    const approver = (input.decidedBy ?? "").trim();
    if (!approver) {
      throw new ApiError(403, "approver_required", "A quorum vote requires an approver identity");
    }
    priorVotes = repo.approvalVotes(row.id);
    const prior = priorVotes.find((vote) => vote.approverId === approver);
    if (prior && prior.idempotencyKey && prior.idempotencyKey === idempotencyKey) {
      return { kind: "quorum_pending", approval: row, quorum: quorumStateOf(quorum, priorVotes), idempotent: true };
    }
    // Checked before the ticket and before appending anything: another
    // approver's vote (or any other change) invalidates the observed version.
    assertBaseVersion(baseVersion, row, priorVotes);
    if (prior) throw conflict("This approver has already voted on the approval");
    // With an approver ring configured, an approve vote must carry an S2
    // ticket signed by the voting approver's registered key. A deny is a
    // refusal and stays terminal (deny wins), exactly as in the local store,
    // so it needs no ticket. No ring keeps the historic server-signed vote.
    const approverRing = config.approvalApproverRing ?? [];
    if (outcome === "approve" && approverRing.length > 0) {
      const verification = verifyVoteTicket({
        ticket: input.ticket ?? null,
        ring: approverRing,
        approvalId: row.id,
        tool: row.tool,
        input: parseJson(row.inputJson),
        approverId: approver,
        now,
      });
      if (!verification.ok) throw voteTicketRejected(verification.reason);
      verifiedVoteTicket = verification;
    }
    const approveVotes = priorVotes.filter((vote) => vote.decision === "approve").length;
    quorumFinalize = outcome === "deny" || approveVotes + 1 >= quorum.m;
  }
  // Fail fast on the single-approver path before step-up and signing; the
  // authoritative check is repeated inside the write transaction below.
  if (!quorum) assertBaseVersion(baseVersion, row, repo.approvalVotes(row.id));

  let stepUpJson: string | null = null;
  const proof = input.stepUp;
  // The built-in TOTP check covers an approve that supplies a `totp` proof on
  // the record's own requirement path and on the configured high-risk path
  // alike, so a `totp` proof is never answered by the presence/shape default.
  // An injected verifier owns proof verification entirely, exactly as before.
  const builtinTotp = !opts.verifyStepUp && proof?.method === TOTP_STEP_UP_METHOD;
  // Record the verified proof for the record's own requirement and, equally,
  // when the injected verifier accepted a proof for a high-risk approval.
  if (
    outcome === "approve" &&
    (row.stepUpRequired === true || (opts.stepUpAlreadyVerified === true && proof) || builtinTotp)
  ) {
    const verifier = opts.verifyStepUp ?? defaultStepUpVerifier;
    // The HTTP route verifies the injected verifier once, for both the
    // high-risk session requirement and this record's own requirement, and
    // tells us here. Trusting that flag is safe only because the route sets it
    // after a real verification; an absent flag re-runs the verifier.
    let verified = opts.stepUpAlreadyVerified === true;
    if (!verified && proof && typeof proof.method === "string" && typeof proof.proof === "string") {
      if (builtinTotp) {
        // The record's own allowlist is enforced before any code is checked, so
        // a record that lists only e.g. `webauthn` never accepts a TOTP code.
        const methods = row.stepUpMethods ?? [];
        if (row.stepUpRequired === true && methods.length > 0 && !methods.includes(TOTP_STEP_UP_METHOD)) {
          throw totpStepUpRefused("totp_method_not_allowed", { approvalId: row.id });
        }
        try {
          assertTotpStepUp({ repo, config, userId: input.decidedBy, code: proof.proof, now });
          verified = true;
        } catch (error) {
          // A precise TOTP refusal (403 step_up_required with its reason) is
          // the answer; anything else is a failed verification, never a pass.
          if (error instanceof ApiError) {
            // Only genuine proof failures consume the per-user budget;
            // configuration/state refusals do not.
            if (isApprovalStepUpProofFailure(error)) {
              const verdict = stepUpLockout.recordFailure(input.decidedBy, now.getTime());
              if (verdict.locked) throw approvalStepUpLockoutError(verdict);
            }
            throw error;
          }
          verified = false;
        }
      } else {
        try {
          verified = (await verifier({ approval: row, proof, deciderId: input.decidedBy, now })) === true;
        } catch {
          verified = false;
        }
      }
    }
    if (!verified) {
      const error = new ApiError(
        403,
        "step_up_required",
        proof ? "Step-up verification was rejected" : "Step-up verification is required for this approval",
        { reason: proof ? "proof_rejected" : "proof_required", method: proof?.method ?? null, approvalId: row.id },
      );
      if (isApprovalStepUpProofFailure(error)) {
        const verdict = stepUpLockout.recordFailure(input.decidedBy, now.getTime());
        if (verdict.locked) throw approvalStepUpLockoutError(verdict);
      }
      throw error;
    }
    // A verified proof resets the user's approval step-up failure budget.
    stepUpLockout.clear(input.decidedBy);
    stepUpJson = JSON.stringify({
      verified: true,
      method: proof!.method,
      proofDigest: sha256Hex(proof!.proof),
    });
  }

  const key = getOrCreateKey(repo, config, row.workspaceId, now);
  const privateKeyPem = loadPrivateKey(repo, config, row.workspaceId);
  if (!privateKeyPem) throw conflict("Workspace signing key is unavailable");

  const decidedAt = nowIso;
  const actionHash = actionHashOf({
    tool: row.tool,
    action: row.action,
    target: row.target,
    input: parseJson(row.inputJson),
  });
  const signedDecision = outcome === "approve" ? "approve" : "refuse";
  const signedPayload = {
    approvalId: row.id,
    decision: signedDecision,
    decidedAt,
    decidedBy: input.decidedBy,
    tool: row.tool,
    action: row.action,
    target: row.target,
    actionHash,
    // Inside the signed payload, so the algorithm identifier itself is signature-covered.
    alg: "ed25519",
  };
  const decisionSignature = signCanonical(signedPayload, privateKeyPem);
  const decisionTicket = {
    ticketVersion: "lokahi.s2.v1",
    nonce: randomToken(16),
    ...signedPayload,
    approverKeyFingerprint: key.keyFingerprint,
    expiresAt: row.expiresAt,
    signature_algorithm: "RFC8785-Ed25519",
    alg: "ed25519",
    signature: decisionSignature,
  };
  const rawNote = input.reason ?? input.note ?? null;
  const safeNote = rawNote === null ? null : redactText(rawNote);
  const auditId = newId("aud");
  const receiptRef = `approval_receipt:${row.id}:${sha256Hex(decisionSignature).slice(0, 16)}`;

  // A vote is signed over the same action binding as the decision, so a vote
  // cannot be moved to another approval or action.
  const voteId = newId("vote");
  const voteSignature = quorum
    ? signCanonical(
        {
          approvalId: row.id,
          decision: outcome,
          approverId: input.decidedBy,
          votedAt: decidedAt,
          actionHash,
          alg: "ed25519",
        },
        privateKeyPem,
      )
    : "";
  const voteInput = quorum
    ? {
        id: voteId,
        workspaceId: row.workspaceId,
        approvalId: row.id,
        approverId: input.decidedBy,
        decision: outcome,
        note: safeNote,
        signature: voteSignature,
        // Ring mode persists the exact approver ticket that was verified; the
        // server's own vote envelope stays in `signature` as audit evidence.
        ticketJson:
          verifiedVoteTicket && input.ticket
            ? JSON.stringify(input.ticket)
            : JSON.stringify({
                approvalId: row.id,
                decision: outcome,
                approverId: input.decidedBy,
                votedAt: decidedAt,
                actionHash,
                signature_algorithm: "RFC8785-Ed25519",
                alg: "ed25519",
                signature: voteSignature,
              }),
        approverKeyFingerprint: verifiedVoteTicket?.approverKeyFingerprint ?? null,
        ticketNonce: verifiedVoteTicket?.nonce ?? null,
        ticketVersion: verifiedVoteTicket?.ticketVersion ?? null,
        stepUpJson,
        idempotencyKey,
        votedAt: decidedAt,
      }
    : null;

  if (quorum && !quorumFinalize && voteInput) {
    const pendingVote = voteInput;
    const recorded = repo.transaction(() => {
      // First statement, synchronously inside BEGIN IMMEDIATE: the final
      // compare-and-set and the write cannot be split by an await or by
      // another SQLite writer.
      assertBaseVersionCurrent(repo, row.id, baseVersion);
      assertTicketNotReplayed(repo, pendingVote);
      return repo.recordApprovalVote(pendingVote);
    });
    if (!recorded) throw conflict("A vote by this approver is already recorded");
    const votes = repo.approvalVotes(row.id);
    return {
      kind: "quorum_pending",
      approval: repo.approvalById(row.id) as ApprovalRow,
      quorum: quorumStateOf(quorum, votes),
      idempotent: false,
    };
  }

  const finalVote = voteInput;
  const updated = repo.transaction(() => {
    // Same rule as the vote-only path: check and mutate in one synchronous
    // SQLite transaction, after every await (step-up, signing) has completed.
    assertBaseVersionCurrent(repo, row.id, baseVersion);
    if (finalVote) {
      assertTicketNotReplayed(repo, finalVote);
      const recorded = repo.recordApprovalVote(finalVote);
      if (!recorded) throw conflict("A vote by this approver is already recorded");
    }
    const decided = repo.decideApproval({
      id: row.id,
      status: outcome === "approve" ? "approved" : "refused",
      decidedAt,
      decidedBy: input.decidedBy,
      decisionNote: safeNote,
      decisionSignature,
      decisionTicketJson: JSON.stringify(decisionTicket),
      decisionIdempotencyKey: idempotencyKey,
      decisionStepUpJson: stepUpJson,
      auditRef: auditId,
      receiptRef,
    });
    if (!decided || decided.status === "pending") throw conflict("Approval was decided by another request");
    const digest = approvalRecordDigest(decided);
    repo.setApprovalDigest(row.id, digest);
    const finalRow = repo.approvalById(row.id) as ApprovalRow;
    const dto = redactSecrets(
      toApprovalDto(finalRow, now, quorum ? repo.approvalVotes(finalRow.id) : []),
    );
    repo.appendApprovalAudit({
      id: auditId,
      workspaceId: row.workspaceId,
      approvalId: row.id,
      action: outcome === "approve" ? "approve" : "deny",
      actor: input.decidedBy,
      decisionStatus: canonicalStatusOf(finalRow),
      reason: safeNote,
      idempotencyKey,
      auditRef: auditId,
      receiptRef,
      payloadJson: JSON.stringify(dto),
      createdAt: decidedAt,
    });
    return finalRow;
  });
  wakeApprovalWaits(repo, updated, nowIso);
  return { kind: "decided", approval: updated, idempotent: false };
}

export interface CancelApprovalInput {
  approvalId: string;
  cancelledBy: string;
  reason?: string | null;
  idempotencyKey?: string | null;
}

export type CancelOutcome =
  | { kind: "cancelled"; approval: ApprovalRow; idempotent: boolean }
  | { kind: "expired"; approval: ApprovalRow };

export function cancelApproval(repo: Repository, input: CancelApprovalInput, now: Date): CancelOutcome {
  const existing = repo.approvalById(input.approvalId);
  if (!existing) throw notFound("Approval not found");
  const nowIso = now.toISOString();
  repo.expireApprovals(nowIso);
  const row = repo.approvalById(input.approvalId);
  if (!row) throw notFound("Approval not found");
  if (row.status === "expired" || row.status === "expired_unowned" || Date.parse(row.expiresAt) <= now.getTime()) {
    return { kind: "expired", approval: row };
  }
  const key = (input.idempotencyKey ?? "").trim() || newId("can");
  if (row.cancelledAt) {
    if (row.cancelIdempotencyKey === key && row.cancelledBy === input.cancelledBy) {
      return { kind: "cancelled", approval: row, idempotent: true };
    }
    throw conflict("Approval is already cancelled");
  }
  if (row.status !== "pending") {
    throw conflict(`Approval is already ${canonicalStatusOf(row)}`);
  }
  const safeReason = input.reason ? redactText(input.reason) : null;
  const auditId = newId("aud");
  const receiptRef = `approval_receipt:${row.id}:${sha256Hex(canonicalizeJcs({ id: row.id, cancelledAt: nowIso, key })).slice(0, 16)}`;
  const updated = repo.transaction(() => {
    const cancelled = repo.cancelApproval({
      id: row.id,
      cancelledAt: nowIso,
      cancelledBy: input.cancelledBy,
      cancelReason: safeReason,
      cancelIdempotencyKey: key,
      auditRef: auditId,
      receiptRef,
      recordDigest: "",
    });
    if (!cancelled) throw conflict("Approval was decided by another request");
    const digest = approvalRecordDigest(cancelled);
    repo.setApprovalDigest(row.id, digest);
    const finalRow = repo.approvalById(row.id) as ApprovalRow;
    const dto = redactSecrets(toApprovalDto(finalRow, now, repo.approvalVotes(finalRow.id)));
    repo.appendApprovalAudit({
      id: auditId,
      workspaceId: row.workspaceId,
      approvalId: row.id,
      action: "cancel",
      actor: input.cancelledBy,
      decisionStatus: "cancelled",
      reason: safeReason,
      idempotencyKey: key,
      auditRef: auditId,
      receiptRef,
      payloadJson: JSON.stringify(dto),
      createdAt: nowIso,
    });
    return finalRow;
  });
  return { kind: "cancelled", approval: updated, idempotent: false };
}

export interface ApprovalVerifyReport {
  valid: boolean;
  recordsChecked: number;
  recordsBrokenAt: string | null;
  recordsReason: string | null;
  auditValid: boolean;
  auditCount: number;
  auditBrokenAt: string | null;
  auditReason: string | null;
}

/** Verify record digests and the append-only audit hash chain for a workspace. */
export function verifyApprovals(repo: Repository, workspaceId: string): ApprovalVerifyReport {
  const rows = repo.listApprovals(workspaceId, { limit: 500 });
  let recordsBrokenAt: string | null = null;
  let recordsReason: string | null = null;
  for (const row of rows) {
    if (!row.recordDigest) continue;
    if (row.recordDigest !== approvalRecordDigest(row)) {
      recordsBrokenAt = row.id;
      recordsReason = "record_digest_mismatch";
      break;
    }
  }
  const audit = repo.verifyApprovalAudit(workspaceId);
  return {
    valid: recordsBrokenAt === null && audit.valid,
    recordsChecked: rows.length,
    recordsBrokenAt,
    recordsReason,
    auditValid: audit.valid,
    auditCount: audit.count,
    auditBrokenAt: audit.brokenAt ?? null,
    auditReason: audit.reason ?? null,
  };
}

/** Record an approval event durably and fan it out to connected SSE clients. */
export function publishApprovalEvent(
  ctx: AppContext,
  type: string,
  workspaceId: string,
  payload: unknown,
): void {
  const event = {
    id: newId("evt"),
    workspaceId,
    type,
    payload,
    createdAt: ctx.now().toISOString(),
  };
  ctx.repo.appendEvent({
    id: event.id,
    workspaceId: event.workspaceId,
    type: event.type,
    payloadJson: JSON.stringify(event.payload),
    createdAt: event.createdAt,
  });
  ctx.events.publish(event);
}
