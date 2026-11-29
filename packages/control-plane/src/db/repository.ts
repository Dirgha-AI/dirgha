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
  BillingOrderRow,
  BillingWebhookEventRow,
  ApprovalStatus,
  EventRow,
  LeadConfirmation,
  LeadRow,
  MembershipRow,
  OAuthIdentityRow,
  OAuthStateRow,
  OAuthTokenRow,
  PolicyRow,
  PublishedArtifactRow,
  Role,
  ScanRow,
  SessionRow,
  TraceRow,
  UserRow,
  UserSettingsRow,
  WorkspaceKeyRow,
  WorkspaceMembershipView,
  WorkspacePlanRow,
  WorkspaceRow,
  WorkspaceSettingsRow,
  WorkspaceSpecRow,
  SpecStatus,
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

function toPublishedArtifact(row: Row): PublishedArtifactRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    slug: str(row.slug),
    title: str(row.title),
    kind: str(row.kind),
    language: str(row.language),
    code: str(row.code),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
  };
}

function toWorkspacePlan(row: Row): WorkspacePlanRow {
  return {
    workspaceId: str(row.workspace_id),
    plan: str(row.plan),
    status: str(row.status),
    provider: nullableStr(row.provider),
    externalCustomerId: nullableStr(row.external_customer_id),
    externalSubscriptionId: nullableStr(row.external_subscription_id),
    updatedAt: str(row.updated_at),
  };
}

function toBillingOrder(row: Row): BillingOrderRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    provider: str(row.provider),
    kind: str(row.kind),
    amountMinor: num(row.amount_minor),
    currency: str(row.currency),
    status: str(row.status),
    externalId: nullableStr(row.external_id),
    checkoutUrl: nullableStr(row.checkout_url),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toOAuthIdentity(row: Row): OAuthIdentityRow {
  return {
    id: str(row.id),
    userId: str(row.user_id),
    provider: str(row.provider),
    providerUserId: str(row.provider_user_id),
    email: str(row.email),
    displayName: nullableStr(row.display_name),
    avatarUrl: nullableStr(row.avatar_url),
    createdAt: str(row.created_at),
    lastLoginAt: nullableStr(row.last_login_at),
  };
}

function toOAuthState(row: Row): OAuthStateRow {
  return {
    stateHash: str(row.state_hash),
    provider: str(row.provider),
    codeVerifier: str(row.code_verifier),
    redirectUri: str(row.redirect_uri),
    redirectAfter: nullableStr(row.redirect_after),
    createdAt: str(row.created_at),
    expiresAt: str(row.expires_at),
    consumedAt: nullableStr(row.consumed_at),
  };
}

function toLead(row: Row): LeadRow {
  return {
    id: str(row.id),
    email: str(row.email),
    source: str(row.source),
    createdAt: str(row.created_at),
    confirmation: str(row.confirmation) as LeadConfirmation,
    confirmationReason: nullableStr(row.confirmation_reason),
  };
}

function toUserSettings(row: Row): UserSettingsRow {
  return {
    userId: str(row.user_id),
    settingsJson: str(row.settings_json),
    updatedAt: str(row.updated_at),
  };
}

function toWorkspaceSettings(row: Row): WorkspaceSettingsRow {
  return {
    workspaceId: str(row.workspace_id),
    settingsJson: str(row.settings_json),
    updatedAt: str(row.updated_at),
  };
}

function toSpec(row: Row): WorkspaceSpecRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    threadId: nullableStr(row.thread_id),
    title: str(row.title),
    prompt: str(row.prompt),
    planMarkdown: str(row.plan_markdown),
    targetFilesJson: str(row.target_files_json),
    status: str(row.status) as SpecStatus,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toOAuthToken(row: Row): OAuthTokenRow {
  return {
    userId: str(row.user_id),
    provider: str(row.provider),
    tokenCiphertext: str(row.token_ciphertext),
    scope: nullableStr(row.scope),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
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

export interface CreatePublishedArtifactInput {
  id: string;
  workspaceId: string;
  slug: string;
  title: string;
  kind: string;
  language: string;
  code: string;
  createdBy: string;
  createdAt: string;
}

export interface CreateOAuthIdentityInput {
  id: string;
  userId: string;
  provider: string;
  providerUserId: string;
  email: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  createdAt: string;
}

export interface CreateOAuthStateInput {
  stateHash: string;
  provider: string;
  codeVerifier: string;
  redirectUri: string;
  redirectAfter?: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface CreateBillingOrderInput {
  id: string;
  workspaceId: string;
  provider: string;
  kind: string;
  amountMinor: number;
  currency: string;
  createdBy: string;
  createdAt: string;
}

export interface CreateSpecInput {
  id: string;
  workspaceId: string;
  threadId?: string | null;
  title: string;
  prompt: string;
  planMarkdown: string;
  targetFilesJson: string;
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

  // ── published artifacts ──────────────────────────────────────────────────
  createPublishedArtifact(input: CreatePublishedArtifactInput): PublishedArtifactRow {
    this.db
      .prepare(
        `INSERT INTO published_artifacts (id, workspace_id, slug, title, kind, language, code, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.slug,
        input.title,
        input.kind,
        input.language,
        input.code,
        input.createdBy,
        input.createdAt,
      );
    return this.publishedArtifactBySlug(input.slug) as PublishedArtifactRow;
  }

  publishedArtifactBySlug(slug: string): PublishedArtifactRow | undefined {
    const row = this.db.prepare("SELECT * FROM published_artifacts WHERE slug = ?").get(slug) as Row | undefined;
    return row ? toPublishedArtifact(row) : undefined;
  }

  listPublishedArtifacts(workspaceId: string, limit = 100): PublishedArtifactRow[] {
    const rows = this.db
      .prepare("SELECT * FROM published_artifacts WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map(toPublishedArtifact);
  }

  deletePublishedArtifact(slug: string): boolean {
    const result = this.db.prepare("DELETE FROM published_artifacts WHERE slug = ?").run(slug);
    return Number(result.changes) > 0;
  }

  // ── billing plans & orders ───────────────────────────────────────────────
  workspacePlan(workspaceId: string): WorkspacePlanRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_plans WHERE workspace_id = ?").get(workspaceId) as
      | Row
      | undefined;
    return row ? toWorkspacePlan(row) : undefined;
  }

  /** Every workspace has a plan row; create the community default on first read. */
  ensureWorkspacePlan(workspaceId: string, nowIso: string): WorkspacePlanRow {
    this.db
      .prepare(
        `INSERT INTO workspace_plans (workspace_id, plan, status, updated_at)
         VALUES (?, 'community', 'active', ?)
         ON CONFLICT(workspace_id) DO NOTHING`,
      )
      .run(workspaceId, nowIso);
    return this.workspacePlan(workspaceId) as WorkspacePlanRow;
  }

  upgradeWorkspacePlan(input: {
    workspaceId: string;
    plan: string;
    provider: string;
    externalCustomerId?: string | null;
    externalSubscriptionId?: string | null;
    updatedAt: string;
  }): WorkspacePlanRow {
    this.db
      .prepare(
        `INSERT INTO workspace_plans
           (workspace_id, plan, status, provider, external_customer_id, external_subscription_id, updated_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           plan = excluded.plan,
           status = 'active',
           provider = excluded.provider,
           external_customer_id = COALESCE(excluded.external_customer_id, workspace_plans.external_customer_id),
           external_subscription_id = COALESCE(excluded.external_subscription_id, workspace_plans.external_subscription_id),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.workspaceId,
        input.plan,
        input.provider,
        input.externalCustomerId ?? null,
        input.externalSubscriptionId ?? null,
        input.updatedAt,
      );
    return this.workspacePlan(input.workspaceId) as WorkspacePlanRow;
  }

  createBillingOrder(input: CreateBillingOrderInput): BillingOrderRow {
    this.db
      .prepare(
        `INSERT INTO billing_orders
           (id, workspace_id, provider, kind, amount_minor, currency, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.provider,
        input.kind,
        input.amountMinor,
        input.currency,
        input.createdBy,
        input.createdAt,
        input.createdAt,
      );
    return this.billingOrderById(input.id) as BillingOrderRow;
  }

  billingOrderById(id: string): BillingOrderRow | undefined {
    const row = this.db.prepare("SELECT * FROM billing_orders WHERE id = ?").get(id) as Row | undefined;
    return row ? toBillingOrder(row) : undefined;
  }

  billingOrderByExternalId(provider: string, externalId: string): BillingOrderRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM billing_orders WHERE provider = ? AND external_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(provider, externalId) as Row | undefined;
    return row ? toBillingOrder(row) : undefined;
  }

  listBillingOrders(workspaceId: string, limit = 100): BillingOrderRow[] {
    const rows = this.db
      .prepare("SELECT * FROM billing_orders WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map(toBillingOrder);
  }

  updateBillingOrder(input: {
    id: string;
    externalId?: string | null;
    checkoutUrl?: string | null;
    status?: string;
    updatedAt: string;
  }): BillingOrderRow | undefined {
    this.db
      .prepare(
        `UPDATE billing_orders SET
           external_id = COALESCE(?, external_id),
           checkout_url = COALESCE(?, checkout_url),
           status = COALESCE(?, status),
           updated_at = ?
         WHERE id = ?`,
      )
      .run(input.externalId ?? null, input.checkoutUrl ?? null, input.status ?? null, input.updatedAt, input.id);
    return this.billingOrderById(input.id);
  }

  /** Transition pending → paid at most once; a second call is a no-op. */
  markBillingOrderPaid(input: { id: string; externalId?: string | null; updatedAt: string }): BillingOrderRow | undefined {
    this.db
      .prepare(
        `UPDATE billing_orders SET status = 'paid', external_id = COALESCE(?, external_id), updated_at = ?
         WHERE id = ? AND status != 'paid'`,
      )
      .run(input.externalId ?? null, input.updatedAt, input.id);
    return this.billingOrderById(input.id);
  }

  /** Durable idempotency gate: true only for the request that inserted the event. */
  recordWebhookEvent(input: {
    id: string;
    provider: string;
    eventId: string;
    eventType: string;
    receivedAt: string;
  }): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO billing_webhook_events (id, provider, event_id, event_type, received_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(provider, event_id) DO NOTHING`,
      )
      .run(input.id, input.provider, input.eventId, input.eventType, input.receivedAt);
    return Number(result.changes) > 0;
  }

  /** Roll back the dedupe marker if processing failed, so the provider can retry. */
  deleteWebhookEvent(id: string): void {
    this.db.prepare("DELETE FROM billing_webhook_events WHERE id = ?").run(id);
  }

  webhookEvent(provider: string, eventId: string): BillingWebhookEventRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM billing_webhook_events WHERE provider = ? AND event_id = ?")
      .get(provider, eventId) as Row | undefined;
    if (!row) return undefined;
    return {
      id: str(row.id),
      provider: str(row.provider),
      eventId: str(row.event_id),
      eventType: str(row.event_type),
      receivedAt: str(row.received_at),
    };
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

  // ── oauth identities & authorisation state ───────────────────────────────
  identityByProvider(provider: string, providerUserId: string): OAuthIdentityRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM oauth_identities WHERE provider = ? AND provider_user_id = ?")
      .get(provider, providerUserId) as Row | undefined;
    return row ? toOAuthIdentity(row) : undefined;
  }

  identitiesForUser(userId: string): OAuthIdentityRow[] {
    const rows = this.db
      .prepare("SELECT * FROM oauth_identities WHERE user_id = ? ORDER BY created_at ASC")
      .all(userId) as Row[];
    return rows.map(toOAuthIdentity);
  }

  createIdentity(input: CreateOAuthIdentityInput): OAuthIdentityRow {
    this.db
      .prepare(
        `INSERT INTO oauth_identities (id, user_id, provider, provider_user_id, email, display_name, avatar_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.userId,
        input.provider,
        input.providerUserId,
        input.email,
        input.displayName ?? null,
        input.avatarUrl ?? null,
        input.createdAt,
      );
    return this.identityByProvider(input.provider, input.providerUserId) as OAuthIdentityRow;
  }

  touchIdentity(id: string, at: string): void {
    this.db.prepare("UPDATE oauth_identities SET last_login_at = ? WHERE id = ?").run(at, id);
  }

  createOAuthState(input: CreateOAuthStateInput): void {
    this.db
      .prepare(
        `INSERT INTO oauth_states (state_hash, provider, code_verifier, redirect_uri, redirect_after, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.stateHash,
        input.provider,
        input.codeVerifier,
        input.redirectUri,
        input.redirectAfter ?? null,
        input.createdAt,
        input.expiresAt,
      );
  }

  /** Single use: consumes the row atomically, so a replayed callback always fails. */
  consumeOAuthState(stateHash: string, nowIso: string): OAuthStateRow | undefined {
    const row = this.db.prepare("SELECT * FROM oauth_states WHERE state_hash = ?").get(stateHash) as
      | Row
      | undefined;
    if (!row) return undefined;
    const existing = toOAuthState(row);
    if (existing.consumedAt || existing.expiresAt <= nowIso) return undefined;
    const result = this.db
      .prepare("UPDATE oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL")
      .run(nowIso, stateHash);
    if (Number(result.changes) === 0) return undefined;
    return { ...existing, consumedAt: nowIso };
  }

  pruneOAuthStates(nowIso: string): number {
    const result = this.db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").run(nowIso);
    return Number(result.changes);
  }

  // ── settings ─────────────────────────────────────────────────────────────
  userSettings(userId: string): UserSettingsRow | undefined {
    const row = this.db.prepare("SELECT * FROM user_settings WHERE user_id = ?").get(userId) as Row | undefined;
    return row ? toUserSettings(row) : undefined;
  }

  saveUserSettings(userId: string, settingsJson: string, updatedAt: string): UserSettingsRow {
    this.db
      .prepare(
        `INSERT INTO user_settings (user_id, settings_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
      )
      .run(userId, settingsJson, updatedAt);
    return this.userSettings(userId) as UserSettingsRow;
  }

  workspaceSettings(workspaceId: string): WorkspaceSettingsRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_settings WHERE workspace_id = ?").get(workspaceId) as
      | Row
      | undefined;
    return row ? toWorkspaceSettings(row) : undefined;
  }

  saveWorkspaceSettings(workspaceId: string, settingsJson: string, updatedAt: string): WorkspaceSettingsRow {
    this.db
      .prepare(
        `INSERT INTO workspace_settings (workspace_id, settings_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
      )
      .run(workspaceId, settingsJson, updatedAt);
    return this.workspaceSettings(workspaceId) as WorkspaceSettingsRow;
  }

  // ── specs / quests ───────────────────────────────────────────────────────
  createSpec(input: CreateSpecInput): WorkspaceSpecRow {
    this.db
      .prepare(
        `INSERT INTO workspace_specs
           (id, workspace_id, thread_id, title, prompt, plan_markdown, target_files_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.threadId ?? null,
        input.title,
        input.prompt,
        input.planMarkdown,
        input.targetFilesJson,
        input.createdAt,
        input.createdAt,
      );
    return this.specById(input.id) as WorkspaceSpecRow;
  }

  specById(id: string): WorkspaceSpecRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_specs WHERE id = ?").get(id) as Row | undefined;
    return row ? toSpec(row) : undefined;
  }

  listSpecs(workspaceId: string, limit = 100): WorkspaceSpecRow[] {
    const rows = this.db
      .prepare("SELECT * FROM workspace_specs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(workspaceId, limit) as Row[];
    return rows.map(toSpec);
  }

  setSpecStatus(id: string, status: SpecStatus, updatedAt: string): WorkspaceSpecRow | undefined {
    const result = this.db
      .prepare("UPDATE workspace_specs SET status = ?, updated_at = ? WHERE id = ? AND status = 'draft'")
      .run(status, updatedAt, id);
    if (Number(result.changes) === 0) return undefined;
    return this.specById(id);
  }

  // ── provider credentials (always encrypted at rest) ───────────────────────
  saveOAuthToken(input: {
    userId: string;
    provider: string;
    tokenCiphertext: string;
    scope?: string | null;
    createdAt: string;
  }): OAuthTokenRow {
    this.db
      .prepare(
        `INSERT INTO oauth_tokens (user_id, provider, token_ciphertext, scope, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, provider) DO UPDATE SET
           token_ciphertext = excluded.token_ciphertext,
           scope = excluded.scope,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.userId,
        input.provider,
        input.tokenCiphertext,
        input.scope ?? null,
        input.createdAt,
        input.createdAt,
      );
    return this.oauthToken(input.userId, input.provider) as OAuthTokenRow;
  }

  oauthToken(userId: string, provider: string): OAuthTokenRow | undefined {
    const row = this.db.prepare("SELECT * FROM oauth_tokens WHERE user_id = ? AND provider = ?").get(userId, provider) as
      | Row
      | undefined;
    return row ? toOAuthToken(row) : undefined;
  }

  // ── leads ────────────────────────────────────────────────────────────────
  /** Idempotent per (email, source): a repeat submit returns the original row. */
  insertLead(input: { id: string; email: string; source: string; createdAt: string }): {
    lead: LeadRow;
    created: boolean;
  } {
    const result = this.db
      .prepare(
        `INSERT INTO leads (id, email, source, created_at, confirmation, confirmation_reason)
         VALUES (?, ?, ?, ?, 'skipped', 'pending')
         ON CONFLICT(email, source) DO NOTHING`,
      )
      .run(input.id, input.email, input.source, input.createdAt);
    const lead = this.leadByEmailAndSource(input.email, input.source) as LeadRow;
    return { lead, created: Number(result.changes) > 0 };
  }

  leadByEmailAndSource(email: string, source: string): LeadRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM leads WHERE email = ? AND source = ?")
      .get(email, source) as Row | undefined;
    return row ? toLead(row) : undefined;
  }

  recordLeadConfirmation(id: string, confirmation: LeadConfirmation, reason: string | null): LeadRow | undefined {
    this.db
      .prepare("UPDATE leads SET confirmation = ?, confirmation_reason = ? WHERE id = ?")
      .run(confirmation, reason, id);
    const row = this.db.prepare("SELECT * FROM leads WHERE id = ?").get(id) as Row | undefined;
    return row ? toLead(row) : undefined;
  }

  countLeads(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS total FROM leads").get() as Row | undefined;
    return num(row?.total);
  }
}
