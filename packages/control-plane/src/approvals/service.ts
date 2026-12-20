/**
 * S2 approval service: intake, truthful listing (stale rows are expired before
 * they are reported) and decisions that fail closed.
 *
 * A decision is signed with the workspace Ed25519 key over the canonical form
 * of `{approvalId, decision, decidedAt, decidedBy, tool, action, target,
 * actionHash}`, so a verifier can prove which action was approved by whom and
 * that the action never changed between request and decision.
 */

import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import type { AppContext } from "../http/context.ts";
import { badRequest, conflict, forbidden, gone, notFound } from "../http/errors.ts";
import { canonicalizeJcs, newId, randomToken, safeEqual, sha256Hex, signCanonical } from "../lib/crypto.ts";
import type { ApprovalNotify, ApprovalRow, ApprovalStatus, NotifyStatus, Role } from "../types.ts";
import { ROLE_RANK } from "../types.ts";
import { getOrCreateKey, loadPrivateKey } from "../policies/keys.ts";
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

export function secondsRemaining(row: ApprovalRow, now: Date): number {
  if (row.status !== "pending") return 0;
  const remaining = Math.floor((Date.parse(row.expiresAt) - now.getTime()) / 1000);
  return remaining > 0 ? remaining : 0;
}

export function toApprovalDto(row: ApprovalRow, now: Date): ApprovalDto {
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
  };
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

  return repo.createApproval({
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
  });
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
  opts: { status?: ApprovalStatus; limit?: number },
  now: Date,
): ApprovalRow[] {
  expireApprovalsAndWakeWaits(repo, now.toISOString());
  return repo.listApprovals(workspaceId, opts);
}

export interface DecideApprovalInput {
  approvalId: string;
  decision: "approve" | "refuse";
  note?: string | null;
  decidedBy: string;
}

export type DecideOutcome =
  | { kind: "decided"; approval: ApprovalRow }
  | { kind: "expired"; approval: ApprovalRow };

/**
 * Decide an approval inside its window. Unknown id is 404, a closed window is
 * 410 (the row is marked expired first), an already decided row is 409, and a
 * deployment without a master key is 503 — never an unsigned decision.
 */
export function decideApproval(
  repo: Repository,
  config: AppConfig,
  input: DecideApprovalInput,
  now: Date,
): DecideOutcome {
  const existing = repo.approvalById(input.approvalId);
  if (!existing) throw notFound("Approval not found");

  const nowIso = now.toISOString();
  expireApprovalsAndWakeWaits(repo, nowIso);
  const row = repo.approvalById(input.approvalId);
  if (!row) throw notFound("Approval not found");

  if (row.status === "expired" || row.status === "expired_unowned" || Date.parse(row.expiresAt) <= now.getTime()) {
    expireApprovalsAndWakeWaits(repo, nowIso);
    return { kind: "expired", approval: repo.approvalById(input.approvalId) as ApprovalRow };
  }
  if (row.status !== "pending") {
    throw conflict(`Approval is already ${row.status}`);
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
  const signedPayload = {
    approvalId: row.id,
    decision: input.decision,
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

  const updated = repo.decideApproval({
    id: row.id,
    status: input.decision === "approve" ? "approved" : "refused",
    decidedAt,
    decidedBy: input.decidedBy,
    decisionNote: input.note ?? null,
    decisionSignature,
    decisionTicketJson: JSON.stringify(decisionTicket),
  });
  if (!updated || updated.status === "pending") throw conflict("Approval was decided by another request");
  wakeApprovalWaits(repo, updated, nowIso);
  return { kind: "decided", approval: updated };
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
