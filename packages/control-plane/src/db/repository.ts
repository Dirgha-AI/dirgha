/**
 * Repository layer: every SQL statement the control plane runs lives here so
 * the slices stay about HTTP semantics. `repo.db` is exposed for a slice that
 * needs a one-off query over its own tables; prefer a named method.
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "./schema.ts";
import type {
  ApiTokenRow,
  ApprovalRow,
  ApprovalStatus,
  EventRow,
  MembershipRow,
  PolicyRow,
  Role,
  ScanRow,
  SessionRow,
  TraceRow,
  UserRow,
  WorkspaceKeyRow,
  WorkspaceMembershipView,
  WorkspaceRow,
} from "../types.ts";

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

function toUser(row: Row): UserRow {
  return {
    id: str(row.id),
    email: str(row.email),
    name: str(row.name),
    passwordHash: str(row.password_hash),
    createdAt: str(row.created_at),
    lastLoginAt: nullableStr(row.last_login_at),
  };
}

function toSession(row: Row): SessionRow {
  return {
    id: str(row.id),
    userId: str(row.user_id),
    tokenHash: str(row.token_hash),
    csrfHash: str(row.csrf_hash),
    createdAt: str(row.created_at),
    expiresAt: str(row.expires_at),
    revokedAt: nullableStr(row.revoked_at),
    userAgent: nullableStr(row.user_agent),
  };
}

function toWorkspace(row: Row): WorkspaceRow {
  return {
    id: str(row.id),
    name: str(row.name),
    slug: str(row.slug),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
  };
}

function toMembership(row: Row): MembershipRow {
  return {
    workspaceId: str(row.workspace_id),
    userId: str(row.user_id),
    role: str(row.role) as Role,
    createdAt: str(row.created_at),
  };
}

function toToken(row: Row): ApiTokenRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    tokenPrefix: str(row.token_prefix),
    tokenHash: str(row.token_hash),
    role: str(row.role) as Role,
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    lastUsedAt: nullableStr(row.last_used_at),
    revokedAt: nullableStr(row.revoked_at),
  };
}

function toKey(row: Row): WorkspaceKeyRow {
  return {
    workspaceId: str(row.workspace_id),
    publicKeyPem: str(row.public_key_pem),
    privateKeyCiphertext: str(row.private_key_ciphertext),
    keyFingerprint: str(row.key_fingerprint),
    algorithm: str(row.algorithm),
    createdAt: str(row.created_at),
  };
}

function toPolicy(row: Row): PolicyRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    starterKey: nullableStr(row.starter_key),
    manifestJson: str(row.manifest_json),
    signedManifestJson: nullableStr(row.signed_manifest_json),
    status: str(row.status) as PolicyRow["status"],
    signerFingerprint: nullableStr(row.signer_fingerprint),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    signedAt: nullableStr(row.signed_at),
  };
}

function toApproval(row: Row): ApprovalRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    tool: str(row.tool),
    action: str(row.action),
    target: str(row.target),
    inputJson: str(row.input_json),
    hostDigest: str(row.host_digest),
    ruleId: nullableStr(row.rule_id),
    ttlSeconds: num(row.ttl_seconds),
    requestedAt: str(row.requested_at),
    expiresAt: str(row.expires_at),
    status: str(row.status) as ApprovalStatus,
    decidedAt: nullableStr(row.decided_at),
    decidedBy: nullableStr(row.decided_by),
    decisionNote: nullableStr(row.decision_note),
    decisionSignature: nullableStr(row.decision_signature),
    decisionTicketJson: nullableStr(row.decision_ticket_json),
    requestedBy: nullableStr(row.requested_by),
  };
}

function toTrace(row: Row): TraceRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    source: str(row.source) as TraceRow["source"],
    traceId: str(row.trace_id),
    entryCount: num(row.entry_count),
    chainHead: str(row.chain_head),
    signerFingerprint: nullableStr(row.signer_fingerprint),
    bundleJson: str(row.bundle_json),
    publicKeyPem: str(row.public_key_pem),
    valid: num(row.valid),
    verificationReason: nullableStr(row.verification_reason),
    createdBy: nullableStr(row.created_by),
    createdAt: str(row.created_at),
  };
}

function toScan(row: Row): ScanRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    kind: str(row.kind) as ScanRow["kind"],
    tool: str(row.tool),
    toolVersion: nullableStr(row.tool_version),
    target: nullableStr(row.target),
    findingCount: num(row.finding_count),
    coverageJson: str(row.coverage_json),
    statesJson: str(row.states_json),
    evidenceJson: str(row.evidence_json),
    createdBy: nullableStr(row.created_by),
    createdAt: str(row.created_at),
  };
}

export interface CreateUserInput {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  createdAt: string;
}

export interface CreateSessionInput {
  id: string;
  userId: string;
  tokenHash: string;
  csrfHash: string;
  createdAt: string;
  expiresAt: string;
  userAgent?: string | null;
}

export interface CreateWorkspaceInput {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  createdAt: string;
}

export interface CreateApiTokenInput {
  id: string;
  workspaceId: string;
  name: string;
  tokenPrefix: string;
  tokenHash: string;
  role: Role;
  createdBy: string;
  createdAt: string;
}

export interface CreatePolicyInput {
  id: string;
  workspaceId: string;
  name: string;
  starterKey?: string | null;
  manifestJson: string;
  createdBy: string;
  createdAt: string;
}

export interface CreateApprovalInput {
  id: string;
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  inputJson: string;
  hostDigest: string;
  ruleId?: string | null;
  ttlSeconds: number;
  requestedAt: string;
  expiresAt: string;
  requestedBy?: string | null;
}

export interface CreateTraceInput {
  id: string;
  workspaceId: string;
  source: TraceRow["source"];
  traceId: string;
  entryCount: number;
  chainHead: string;
  signerFingerprint?: string | null;
  bundleJson: string;
  publicKeyPem: string;
  valid: boolean;
  verificationReason?: string | null;
  createdBy?: string | null;
  createdAt: string;
}

export interface CreateScanInput {
  id: string;
  workspaceId: string;
  kind: ScanRow["kind"];
  tool: string;
  toolVersion?: string | null;
  target?: string | null;
  findingCount: number;
  coverageJson: string;
  statesJson: string;
  evidenceJson: string;
  createdBy?: string | null;
  createdAt: string;
}

export class Repository {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    const resolved = dbPath === ":memory:" ? dbPath : resolve(dbPath);
    if (resolved !== ":memory:") mkdirSync(dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    migrate(this.db);
  }

  close(): void {
    this.db.close();
  }

  // ── users ────────────────────────────────────────────────────────────────
  createUser(input: CreateUserInput): UserRow {
    this.db
      .prepare(
        "INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.id, input.email.toLowerCase(), input.name, input.passwordHash, input.createdAt);
    return this.userById(input.id) as UserRow;
  }

  userById(id: string): UserRow | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Row | undefined;
    return row ? toUser(row) : undefined;
  }

  userByEmail(email: string): UserRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM users WHERE email = ?")
      .get(email.toLowerCase()) as Row | undefined;
    return row ? toUser(row) : undefined;
  }

  markUserLogin(id: string, at: string): void {
    this.db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(at, id);
  }

  updateUserPassword(id: string, passwordHash: string): void {
    this.db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, id);
  }

  // ── sessions ─────────────────────────────────────────────────────────────
  createSession(input: CreateSessionInput): SessionRow {
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, csrf_hash, created_at, expires_at, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.userId,
        input.tokenHash,
        input.csrfHash,
        input.createdAt,
        input.expiresAt,
        input.userAgent ?? null,
      );
    return this.sessionById(input.id) as SessionRow;
  }

  sessionById(id: string): SessionRow | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return row ? toSession(row) : undefined;
  }

  sessionByTokenHash(tokenHash: string): SessionRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE token_hash = ?")
      .get(tokenHash) as Row | undefined;
    return row ? toSession(row) : undefined;
  }

  revokeSession(id: string, at: string): void {
    this.db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(at, id);
  }

  revokeAllSessions(userId: string, at: string): void {
    this.db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(at, userId);
  }

  // ── workspaces & membership ──────────────────────────────────────────────
  createWorkspace(input: CreateWorkspaceInput): WorkspaceRow {
    this.db
      .prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.id, input.name, input.slug, input.createdBy, input.createdAt);
    this.addMember({ workspaceId: input.id, userId: input.createdBy, role: "owner", createdAt: input.createdAt });
    return this.workspaceById(input.id) as WorkspaceRow;
  }

  workspaceById(id: string): WorkspaceRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Row | undefined;
    return row ? toWorkspace(row) : undefined;
  }

  workspaceBySlug(slug: string): WorkspaceRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE slug = ?").get(slug) as Row | undefined;
    return row ? toWorkspace(row) : undefined;
  }

  listWorkspacesForUser(userId: string): WorkspaceMembershipView[] {
    const rows = this.db
      .prepare(
        `SELECT w.*, m.role AS member_role FROM workspaces w
         JOIN workspace_members m ON m.workspace_id = w.id
         WHERE m.user_id = ? ORDER BY w.created_at ASC`,
      )
      .all(userId) as Row[];
    return rows.map((row) => ({ ...toWorkspace(row), role: str(row.member_role) as Role }));
  }

  addMember(input: { workspaceId: string; userId: string; role: Role; createdAt: string }): MembershipRow {
    this.db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role`,
      )
      .run(input.workspaceId, input.userId, input.role, input.createdAt);
    return { ...input } as MembershipRow;
  }

  memberRole(workspaceId: string, userId: string): Role | undefined {
    const row = this.db
      .prepare("SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
      .get(workspaceId, userId) as Row | undefined;
    return row ? (str(row.role) as Role) : undefined;
  }

  listMembers(workspaceId: string): MembershipRow[] {
    const rows = this.db
      .prepare(
        `SELECT m.*, u.email AS user_email FROM workspace_members m
         JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.created_at ASC`,
      )
      .all(workspaceId) as Row[];
    return rows.map(toMembership);
  }

  // ── api tokens ───────────────────────────────────────────────────────────
  createApiToken(input: CreateApiTokenInput): ApiTokenRow {
    this.db
      .prepare(
        `INSERT INTO api_tokens (id, workspace_id, name, token_prefix, token_hash, role, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.name,
        input.tokenPrefix,
        input.tokenHash,
        input.role,
        input.createdBy,
        input.createdAt,
      );
    return this.apiTokenById(input.id) as ApiTokenRow;
  }

  apiTokenById(id: string): ApiTokenRow | undefined {
    const row = this.db.prepare("SELECT * FROM api_tokens WHERE id = ?").get(id) as Row | undefined;
    return row ? toToken(row) : undefined;
  }

  apiTokenByHash(tokenHash: string): ApiTokenRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM api_tokens WHERE token_hash = ?")
      .get(tokenHash) as Row | undefined;
    return row ? toToken(row) : undefined;
  }

  listApiTokens(workspaceId: string): ApiTokenRow[] {
    const rows = this.db
      .prepare("SELECT * FROM api_tokens WHERE workspace_id = ? ORDER BY created_at ASC")
      .all(workspaceId) as Row[];
    return rows.map(toToken);
  }

  revokeApiToken(workspaceId: string, id: string, at: string): boolean {
    const result = this.db
      .prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL")
      .run(at, id, workspaceId);
    return Number(result.changes) > 0;
  }

  touchApiToken(id: string, at: string): void {
    this.db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(at, id);
  }

  // ── workspace signing keys ───────────────────────────────────────────────
  saveWorkspaceKey(input: WorkspaceKeyRow): WorkspaceKeyRow {
    this.db
      .prepare(
        `INSERT INTO workspace_keys (workspace_id, public_key_pem, private_key_ciphertext, key_fingerprint, algorithm, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           public_key_pem = excluded.public_key_pem,
           private_key_ciphertext = excluded.private_key_ciphertext,
           key_fingerprint = excluded.key_fingerprint,
           algorithm = excluded.algorithm,
           created_at = excluded.created_at`,
      )
      .run(
        input.workspaceId,
        input.publicKeyPem,
        input.privateKeyCiphertext,
        input.keyFingerprint,
        input.algorithm,
        input.createdAt,
      );
    return this.workspaceKey(input.workspaceId) as WorkspaceKeyRow;
  }

  workspaceKey(workspaceId: string): WorkspaceKeyRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM workspace_keys WHERE workspace_id = ?")
      .get(workspaceId) as Row | undefined;
    return row ? toKey(row) : undefined;
  }

  // ── policies ─────────────────────────────────────────────────────────────
  createPolicy(input: CreatePolicyInput): PolicyRow {
    this.db
      .prepare(
        `INSERT INTO policies (id, workspace_id, name, starter_key, manifest_json, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.name,
        input.starterKey ?? null,
        input.manifestJson,
        input.createdBy,
        input.createdAt,
      );
    return this.policyById(input.id) as PolicyRow;
  }

  listPolicies(workspaceId: string): PolicyRow[] {
    const rows = this.db
      .prepare("SELECT * FROM policies WHERE workspace_id = ? ORDER BY created_at DESC")
      .all(workspaceId) as Row[];
    return rows.map(toPolicy);
  }

  policyById(id: string): PolicyRow | undefined {
    const row = this.db.prepare("SELECT * FROM policies WHERE id = ?").get(id) as Row | undefined;
    return row ? toPolicy(row) : undefined;
  }

  savePolicySignature(input: {
    id: string;
    signedManifestJson: string;
    signerFingerprint: string;
    signedAt: string;
  }): PolicyRow | undefined {
    this.db
      .prepare(
        `UPDATE policies SET signed_manifest_json = ?, status = 'signed', signer_fingerprint = ?, signed_at = ?
         WHERE id = ?`,
      )
      .run(input.signedManifestJson, input.signerFingerprint, input.signedAt, input.id);
    return this.policyById(input.id);
  }

  deletePolicy(workspaceId: string, id: string): boolean {
    const result = this.db
      .prepare("DELETE FROM policies WHERE id = ? AND workspace_id = ?")
      .run(id, workspaceId);
    return Number(result.changes) > 0;
  }

  // ── approvals ────────────────────────────────────────────────────────────
  createApproval(input: CreateApprovalInput): ApprovalRow {
    this.db
      .prepare(
        `INSERT INTO approvals (id, workspace_id, tool, action, target, input_json, host_digest, rule_id,
           ttl_seconds, requested_at, expires_at, status, requested_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.tool,
        input.action,
        input.target,
        input.inputJson,
        input.hostDigest,
        input.ruleId ?? null,
        input.ttlSeconds,
        input.requestedAt,
        input.expiresAt,
        input.requestedBy ?? null,
      );
    return this.approvalById(input.id) as ApprovalRow;
  }

  approvalById(id: string): ApprovalRow | undefined {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  listApprovals(workspaceId: string, opts?: { status?: ApprovalStatus; limit?: number }): ApprovalRow[] {
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
    const rows = opts?.status
      ? (this.db
          .prepare(
            "SELECT * FROM approvals WHERE workspace_id = ? AND status = ? ORDER BY requested_at DESC LIMIT ?",
          )
          .all(workspaceId, opts.status, limit) as Row[])
      : (this.db
          .prepare("SELECT * FROM approvals WHERE workspace_id = ? ORDER BY requested_at DESC LIMIT ?")
          .all(workspaceId, limit) as Row[]);
    return rows.map(toApproval);
  }

  decideApproval(input: {
    id: string;
    status: Exclude<ApprovalStatus, "pending" | "expired">;
    decidedAt: string;
    decidedBy: string;
    decisionNote: string | null;
    decisionSignature: string;
    decisionTicketJson: string;
  }): ApprovalRow | undefined {
    this.db
      .prepare(
        `UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?,
           decision_signature = ?, decision_ticket_json = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(
        input.status,
        input.decidedAt,
        input.decidedBy,
        input.decisionNote,
        input.decisionSignature,
        input.decisionTicketJson,
        input.id,
      );
    return this.approvalById(input.id);
  }

  expireApprovals(nowIso: string): string[] {
    const rows = this.db
      .prepare("SELECT id FROM approvals WHERE status = 'pending' AND expires_at <= ?")
      .all(nowIso) as Row[];
    const ids = rows.map((row) => str(row.id));
    if (ids.length === 0) return ids;
    const statement = this.db.prepare(
      "UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'",
    );
    for (const id of ids) statement.run(nowIso, id);
    return ids;
  }

  // ── traces ───────────────────────────────────────────────────────────────
  createTrace(input: CreateTraceInput): TraceRow {
    this.db
      .prepare(
        `INSERT INTO traces (id, workspace_id, source, trace_id, entry_count, chain_head, signer_fingerprint,
           bundle_json, public_key_pem, valid, verification_reason, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.source,
        input.traceId,
        input.entryCount,
        input.chainHead,
        input.signerFingerprint ?? null,
        input.bundleJson,
        input.publicKeyPem,
        input.valid ? 1 : 0,
        input.verificationReason ?? null,
        input.createdBy ?? null,
        input.createdAt,
      );
    return this.traceById(input.id) as TraceRow;
  }

  traceById(id: string): TraceRow | undefined {
    const row = this.db.prepare("SELECT * FROM traces WHERE id = ?").get(id) as Row | undefined;
    return row ? toTrace(row) : undefined;
  }

  listTraces(workspaceId: string, limit = 100): TraceRow[] {
    const rows = this.db
      .prepare("SELECT * FROM traces WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map(toTrace);
  }

  // ── scans ────────────────────────────────────────────────────────────────
  createScan(input: CreateScanInput): ScanRow {
    this.db
      .prepare(
        `INSERT INTO scans (id, workspace_id, kind, tool, tool_version, target, finding_count,
           coverage_json, states_json, evidence_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.kind,
        input.tool,
        input.toolVersion ?? null,
        input.target ?? null,
        input.findingCount,
        input.coverageJson,
        input.statesJson,
        input.evidenceJson,
        input.createdBy ?? null,
        input.createdAt,
      );
    return this.scanById(input.id) as ScanRow;
  }

  scanById(id: string): ScanRow | undefined {
    const row = this.db.prepare("SELECT * FROM scans WHERE id = ?").get(id) as Row | undefined;
    return row ? toScan(row) : undefined;
  }

  listScans(workspaceId: string, limit = 100): ScanRow[] {
    const rows = this.db
      .prepare("SELECT * FROM scans WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map(toScan);
  }

  // ── events ───────────────────────────────────────────────────────────────
  appendEvent(input: { id: string; workspaceId: string; type: string; payloadJson: string; createdAt: string }): EventRow {
    this.db
      .prepare("INSERT INTO events (id, workspace_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.id, input.workspaceId, input.type, input.payloadJson, input.createdAt);
    return {
      id: input.id,
      workspaceId: input.workspaceId,
      type: input.type,
      payloadJson: input.payloadJson,
      createdAt: input.createdAt,
    };
  }

  listEvents(workspaceId: string, limit = 100): EventRow[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map((row) => ({
      id: str(row.id),
      workspaceId: str(row.workspace_id),
      type: str(row.type),
      payloadJson: str(row.payload_json),
      createdAt: str(row.created_at),
    }));
  }
}
