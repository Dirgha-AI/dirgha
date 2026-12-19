/**
 * Mobile-friendly approval follow-up: a minimal deep-linkable pending view,
 * decision visibility rules, and the persistence that makes a repeated
 * decision return the original result instead of applying twice.
 */

import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { redactText } from "../notifications/redact.ts";
import { ROLE_RANK, type ApprovalRow, type Role } from "../types.ts";

function pendingSecondsRemaining(row: ApprovalRow, now: Date): number {
  if (row.status !== "pending") return 0;
  const remaining = Math.floor((Date.parse(row.expiresAt) - now.getTime()) / 1000);
  return remaining > 0 ? remaining : 0;
}

export interface PendingApprovalView {
  id: string;
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  status: ApprovalRow["status"];
  requestedAt: string;
  expiresAt: string;
  secondsRemaining: number;
  assigneeUserId: string | null;
  assigneeRole: string | null;
  deepLink: string;
  appLink: string;
}

export function approvalDeepLink(config: AppConfig, approvalId: string): string {
  const base = (config.leads?.webBaseUrl ?? "https://dirgha.ai").replace(/\/+$/, "");
  return `${base}/approvals/${encodeURIComponent(approvalId)}`;
}

export function approvalAppLink(approvalId: string): string {
  return `dirgha://approvals/${encodeURIComponent(approvalId)}`;
}

/** Minimal pending row: no tool input, digest, signature or ticket. */
export function toPendingApprovalView(row: ApprovalRow, now: Date, config: AppConfig): PendingApprovalView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    tool: redactText(row.tool),
    action: redactText(row.action),
    target: redactText(row.target),
    status: row.status,
    requestedAt: row.requestedAt,
    expiresAt: row.expiresAt,
    secondsRemaining: pendingSecondsRemaining(row, now),
    assigneeUserId: row.assigneeUserId,
    assigneeRole: row.assigneeRole,
    deepLink: approvalDeepLink(config, row.id),
    appLink: approvalAppLink(row.id),
  };
}

/** Non-throwing counterpart of `assertMayDecide` for filtered follow-up lists. */
export function mayDecide(row: ApprovalRow, identity: { userId: string }, role: Role): boolean {
  if (row.assigneeUserId) {
    if (row.assigneeUserId === identity.userId) return true;
    return ROLE_RANK[role] >= ROLE_RANK.admin;
  }
  if (row.assigneeRole) {
    const required = row.assigneeRole as Role;
    return ROLE_RANK[role] >= (ROLE_RANK[required] ?? 0);
  }
  return true;
}

export interface DecisionResultRow {
  approvalId: string;
  workspaceId: string;
  decision: "approve" | "refuse";
  decidedBy: string;
  statusCode: number;
  responseJson: string;
  createdAt: string;
}

export interface DecisionIdempotencyRow {
  workspaceId: string;
  keyHash: string;
  approvalId: string;
  decision: "approve" | "refuse";
  statusCode: number;
  responseJson: string;
  createdAt: string;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function num(value: unknown): number {
  return typeof value === "number" ? Number(value ?? 0) : Number(value ?? 0);
}

export function decisionResultByApproval(repo: Repository, approvalId: string): DecisionResultRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM approval_decision_results WHERE approval_id = ?")
    .get(approvalId) as Row | undefined;
  if (!row) return undefined;
  return {
    approvalId: str(row.approval_id),
    workspaceId: str(row.workspace_id),
    decision: str(row.decision) as DecisionResultRow["decision"],
    decidedBy: str(row.decided_by),
    statusCode: num(row.status_code),
    responseJson: str(row.response_json),
    createdAt: str(row.created_at),
  };
}

export function saveDecisionResult(
  repo: Repository,
  input: {
    approvalId: string;
    workspaceId: string;
    decision: "approve" | "refuse";
    decidedBy: string;
    statusCode: number;
    responseJson: string;
    createdAt: string;
  },
): void {
  repo.db
    .prepare(
      `INSERT OR IGNORE INTO approval_decision_results
         (approval_id, workspace_id, decision, decided_by, status_code, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.approvalId,
      input.workspaceId,
      input.decision,
      input.decidedBy,
      input.statusCode,
      input.responseJson,
      input.createdAt,
    );
}

export function idempotencyByKey(
  repo: Repository,
  workspaceId: string,
  keyHash: string,
): DecisionIdempotencyRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM approval_decision_idempotency WHERE workspace_id = ? AND key_hash = ?")
    .get(workspaceId, keyHash) as Row | undefined;
  if (!row) return undefined;
  return {
    workspaceId: str(row.workspace_id),
    keyHash: str(row.key_hash),
    approvalId: str(row.approval_id),
    decision: str(row.decision) as DecisionIdempotencyRow["decision"],
    statusCode: num(row.status_code),
    responseJson: str(row.response_json),
    createdAt: str(row.created_at),
  };
}

export function saveDecisionIdempotency(
  repo: Repository,
  input: {
    workspaceId: string;
    keyHash: string;
    approvalId: string;
    decision: "approve" | "refuse";
    statusCode: number;
    responseJson: string;
    createdAt: string;
  },
): void {
  repo.db
    .prepare(
      `INSERT OR IGNORE INTO approval_decision_idempotency
         (workspace_id, key_hash, approval_id, decision, status_code, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.workspaceId,
      input.keyHash,
      input.approvalId,
      input.decision,
      input.statusCode,
      input.responseJson,
      input.createdAt,
    );
}
