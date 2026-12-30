/**
 * Repository layer: every SQL statement the control plane runs lives here so
 * the slices stay about HTTP semantics. `repo.db` is exposed for a slice that
 * needs a one-off query over its own tables; prefer a named method.
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "./schema.ts";
import { PostgresStoreDatabase, isPostgresUrl } from "./postgres/database.ts";
import { canonicalizeJcs, newId, sha256Hex } from "../lib/crypto.ts";
import { DEFAULT_AGENTS } from "../agents/defaults.ts";
import { seatLimitForPlan } from "../workspaces/seats.ts";
import type {
  AgentMemoryRow,
  AgentMessageRow,
  AgentRow,
  AgentRunRow,
  AgentThreadRow,
  ApprovalNotify,
  ContactDeliveryStatus,
  ContactSubmissionRow,
  DeviceRow,
  DeviceTaskAction,
  DeviceTaskRow,
  DeviceTaskStatus,
  DeviceTaskVerdict,
  NotifyStatus,
  RunCommentRow,
  RunRecordRow,
  RunShareRow,
  WorkspaceInstructionRow,
  WorkspaceInviteRow,
  WorkspaceIssueRow,
  WorkspaceSkillRow,
  ApiTokenRow,
  ApprovalRow,
  ApprovalAuditRow,
  ApprovalVoteRow,
  BillingOrderRow,
  BillingReconciliationAction,
  BillingReconciliationAuditRow,
  BillingWebhookEventRow,
  WorkspaceEntitlementRow,
  ApprovalStatus,
  EventRow,
  EvidenceBundleRow,
  LeadConfirmation,
  LeadInterest,
  LeadRow,
  LeadStatus,
  MembershipRow,
  OAuthIdentityRow,
  OAuthStateRow,
  OAuthTokenRow,
  OidcLogoutEventRow,
  OidcRoleGrantRow,
  PairedDeviceRow,
  PairingCodeRow,
  PolicyRow,
  PublishedArtifactRow,
  Role,
  ScanRow,
  SessionRow,
  TraceRow,
  UserRow,
  UserSettingsRow,
  WorkspaceKeyRow,
  WorkspaceKeyVersionRow,
  SiemConfigRow,
  SiemCheckpointRow,
  SiemDeadLetterRow,
  WorkspaceRetentionPolicyRow,
  DeletionReceiptRow,
  WorkspaceMembershipView,
  WorkspacePlanRow,
  WorkspaceRow,
  WorkspaceSettingsRow,
  WorkspaceSpecRow,
  SpecStatus,
} from "../types.ts";
import { ROLE_RANK } from "../types.ts";

type Row = Record<string, unknown>;

/**
 * How long a workspace's memory pool may be reused. Writes invalidate it
 * exactly; the TTL only bounds staleness if a second process writes the same
 * database file.
 */
const MEMORY_POOL_TTL_MS = 5_000;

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
    stepUpAt: nullableStr(row.step_up_at),
    stepUpMethod: nullableStr(row.step_up_method),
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


function approvalAuditHash(input: {
  id: string;
  workspaceId: string;
  approvalId: string;
  action: string;
  actor: string;
  decisionStatus: string;
  reason: string | null;
  idempotencyKey: string | null;
  auditRef: string;
  receiptRef: string | null;
  payloadJson: string;
  createdAt: string;
  prevHash: string;
}): string {
  return sha256Hex(
    canonicalizeJcs({
      id: input.id,
      workspaceId: input.workspaceId,
      approvalId: input.approvalId,
      action: input.action,
      actor: input.actor,
      decisionStatus: input.decisionStatus,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      auditRef: input.auditRef,
      receiptRef: input.receiptRef,
      payloadJson: input.payloadJson,
      createdAt: input.createdAt,
      prevHash: input.prevHash,
    }),
  );
}

function toApproval(row: Row): ApprovalRow {
  let stepUpMethods: string[] = [];
  const methodsJson = nullableStr(row.step_up_methods_json);
  if (methodsJson) {
    try {
      const parsed = JSON.parse(methodsJson) as unknown;
      if (Array.isArray(parsed)) stepUpMethods = parsed.filter((m): m is string => typeof m === "string");
    } catch {
      stepUpMethods = [];
    }
  }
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
    assigneeUserId: nullableStr(row.assignee_user_id),
    assigneeRole: nullableStr(row.assignee_role),
    notify: (nullableStr(row.notify) ?? "none") as ApprovalNotify,
    notifyStatus: nullableStr(row.notify_status) as NotifyStatus | null,
    notifyReason: nullableStr(row.notify_reason),
    kind: nullableStr(row.kind) ?? "tool_action",
    riskLevel: nullableStr(row.risk_level) ?? "medium",
    resourceSummary: nullableStr(row.resource_summary),
    diffRef: nullableStr(row.diff_ref),
    contextRef: nullableStr(row.context_ref),
    requesterKind: nullableStr(row.requester_kind) ?? "agent",
    requesterLabel: nullableStr(row.requester_label),
    stepUpRequired: num(row.step_up_required ?? 0) === 1,
    stepUpMethods,
    decisionIdempotencyKey: nullableStr(row.decision_idempotency_key),
    decisionStepUpJson: nullableStr(row.decision_step_up_json),
    cancelledAt: nullableStr(row.cancelled_at),
    cancelledBy: nullableStr(row.cancelled_by),
    cancelReason: nullableStr(row.cancel_reason),
    cancelIdempotencyKey: nullableStr(row.cancel_idempotency_key),
    auditRef: nullableStr(row.audit_ref),
    receiptRef: nullableStr(row.receipt_ref),
    recordDigest: nullableStr(row.record_digest),
    quorumM: row.quorum_m === null || row.quorum_m === undefined ? null : num(row.quorum_m),
    quorumN: row.quorum_n === null || row.quorum_n === undefined ? null : num(row.quorum_n),
  };
}

function toApprovalVote(row: Row): ApprovalVoteRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    approvalId: str(row.approval_id),
    approverId: str(row.approver_id),
    decision: str(row.decision) as "approve" | "deny",
    note: nullableStr(row.note),
    signature: str(row.signature),
    ticketJson: nullableStr(row.ticket_json),
    approverKeyFingerprint: nullableStr(row.approver_key_fingerprint),
    ticketNonce: nullableStr(row.ticket_nonce),
    ticketVersion: nullableStr(row.ticket_version),
    stepUpJson: nullableStr(row.step_up_json),
    idempotencyKey: nullableStr(row.idempotency_key),
    votedAt: str(row.voted_at),
  };
}

function toApprovalAudit(row: Row): ApprovalAuditRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    approvalId: str(row.approval_id),
    action: str(row.action) as ApprovalAuditRow["action"],
    actor: str(row.actor),
    decisionStatus: str(row.decision_status),
    reason: nullableStr(row.reason),
    idempotencyKey: nullableStr(row.idempotency_key),
    auditRef: str(row.audit_ref),
    receiptRef: nullableStr(row.receipt_ref),
    payloadJson: str(row.payload_json),
    prevHash: str(row.prev_hash),
    entryHash: str(row.entry_hash),
    createdAt: str(row.created_at),
  };
}

function toRunRecord(row: Row): RunRecordRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    title: str(row.title),
    verdictsJson: str(row.verdicts_json),
    traceBundleJson: nullableStr(row.trace_bundle_json),
    tracePublicKeyPem: nullableStr(row.trace_public_key_pem),
    traceValid: row.trace_valid === null || row.trace_valid === undefined ? null : num(row.trace_valid),
    traceReason: nullableStr(row.trace_reason),
    transcript: nullableStr(row.transcript),
    artifactsJson: str(row.artifacts_json),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
  };
}

function toRunShare(row: Row): RunShareRow {
  return {
    id: str(row.id),
    runId: str(row.run_id),
    workspaceId: str(row.workspace_id),
    tokenHash: str(row.token_hash),
    tokenPrefix: str(row.token_prefix),
    redact: num(row.redact),
    expiresAt: nullableStr(row.expires_at),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    revokedAt: nullableStr(row.revoked_at),
    lastUsedAt: nullableStr(row.last_used_at),
  };
}

function toRunComment(row: Row): RunCommentRow {
  return {
    id: str(row.id),
    runId: str(row.run_id),
    workspaceId: str(row.workspace_id),
    targetKind: str(row.target_kind) as RunCommentRow["targetKind"],
    targetId: nullableStr(row.target_id),
    replyTo: nullableStr(row.reply_to),
    body: str(row.body),
    authorUserId: str(row.author_user_id),
    createdAt: str(row.created_at),
    resolvedAt: nullableStr(row.resolved_at),
    resolvedBy: nullableStr(row.resolved_by),
  };
}

function toInvite(row: Row): WorkspaceInviteRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    email: str(row.email),
    role: str(row.role) as Role,
    tokenHash: str(row.token_hash),
    tokenPrefix: str(row.token_prefix),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    expiresAt: str(row.expires_at),
    acceptedAt: nullableStr(row.accepted_at),
    acceptedBy: nullableStr(row.accepted_by),
    revokedAt: nullableStr(row.revoked_at),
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

function toEvidenceBundle(row: Row): EvidenceBundleRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    bundleId: nullableStr(row.bundle_id),
    bundleDigest: str(row.bundle_digest),
    receiptCount: num(row.receipt_count),
    signerFingerprint: nullableStr(row.signer_fingerprint),
    bundleJson: str(row.bundle_json),
    publicKeyPem: str(row.public_key_pem),
    verified: num(row.verified),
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

const DESKTOP_EVIDENCE_KINDS = ["checkpoint", "browser-proof"] as const;
export type DesktopEvidenceKind = (typeof DESKTOP_EVIDENCE_KINDS)[number];
export const DESKTOP_EVIDENCE_MAX_BYTES = 2 * 1024 * 1024;

export function isDesktopEvidenceKind(value: unknown): value is DesktopEvidenceKind {
  return typeof value === "string" && (DESKTOP_EVIDENCE_KINDS as readonly string[]).includes(value);
}

export interface DesktopEvidenceRow {
  id: string;
  workspaceId: string;
  threadId: string;
  kind: DesktopEvidenceKind;
  payloadJson: string;
  createdBy: string;
  createdAt: string;
}

function toDesktopEvidence(row: Row): DesktopEvidenceRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    threadId: str(row.thread_id),
    kind: str(row.kind) as DesktopEvidenceKind,
    payloadJson: str(row.payload_json),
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
    seats: num(row.seats),
    expiresAt: nullableStr(row.expires_at),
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

function toBillingReconciliationAudit(row: Row): BillingReconciliationAuditRow {
  return {
    id: str(row.id),
    runId: str(row.run_id),
    workspaceId: str(row.workspace_id),
    provider: str(row.provider),
    subscriptionId: str(row.subscription_id),
    action: str(row.action) as BillingReconciliationAction,
    direction: nullableStr(row.direction) as BillingReconciliationAuditRow["direction"],
    reason: str(row.reason),
    fromStatus: nullableStr(row.from_status),
    toStatus: nullableStr(row.to_status),
    fromCurrentEnd: nullableStr(row.from_current_end),
    toCurrentEnd: nullableStr(row.to_current_end),
    fromPaidCount:
      row.from_paid_count === null || row.from_paid_count === undefined ? null : num(row.from_paid_count),
    toPaidCount: row.to_paid_count === null || row.to_paid_count === undefined ? null : num(row.to_paid_count),
    checkedAt: str(row.checked_at),
    createdAt: str(row.created_at),
  };
}

function toWorkspaceEntitlement(row: Row): WorkspaceEntitlementRow {
  return {
    workspaceId: str(row.workspace_id),
    provider: str(row.provider),
    plan: str(row.plan),
    subscriptionId: nullableStr(row.subscription_id),
    providerStatus: str(row.provider_status),
    currentEnd: nullableStr(row.current_end),
    paidCount: num(row.paid_count),
    graceDays: num(row.grace_days),
    lastEventId: nullableStr(row.last_event_id),
    lastSyncedAt: nullableStr(row.last_synced_at),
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
    nonce: nullableStr(row.nonce),
  };
}

function toLead(row: Row): LeadRow {
  let interests: LeadInterest[] = ["security", "releases"];
  const rawInterests = row.interests_json;
  if (typeof rawInterests === "string") {
    try {
      const parsed: unknown = JSON.parse(rawInterests);
      if (Array.isArray(parsed) && parsed.every((value) => typeof value === "string")) {
        interests = parsed as LeadInterest[];
      }
    } catch {
      // Keep the default for a malformed legacy value rather than failing reads.
    }
  }
  return {
    id: str(row.id),
    email: str(row.email),
    source: str(row.source),
    createdAt: str(row.created_at),
    confirmation: str(row.confirmation) as LeadConfirmation,
    confirmationReason: nullableStr(row.confirmation_reason),
    interests,
    status: (nullableStr(row.status) ?? "pending") as LeadStatus,
    confirmTokenHash: nullableStr(row.confirm_token_hash),
    tokenExpiresAt: nullableStr(row.token_expires_at),
    confirmedAt: nullableStr(row.confirmed_at),
    unsubscribedAt: nullableStr(row.unsubscribed_at),
  };
}

function toContactSubmission(row: Row): ContactSubmissionRow {
  return {
    id: str(row.id),
    name: str(row.name),
    email: str(row.email),
    company: nullableStr(row.company),
    source: str(row.source),
    message: str(row.message),
    status: str(row.status) as ContactDeliveryStatus,
    attempts: num(row.attempts),
    deliveryReason: nullableStr(row.delivery_reason),
    ipHash: nullableStr(row.ip_hash),
    userAgent: nullableStr(row.user_agent),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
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

function toAgent(row: Row): AgentRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    role: str(row.role),
    systemPrompt: str(row.system_prompt),
    model: str(row.model),
    status: str(row.status),
    lastActiveAt: nullableStr(row.last_active_at),
    createdAt: str(row.created_at),
  };
}

function toThread(row: Row): AgentThreadRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    agentId: str(row.agent_id),
    title: str(row.title),
    status: str(row.status),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toMessage(row: Row): AgentMessageRow {
  return {
    id: str(row.id),
    threadId: str(row.thread_id),
    workspaceId: str(row.workspace_id),
    role: str(row.role),
    content: str(row.content),
    toolCallsJson: str(row.tool_calls_json),
    artifactsJson: str(row.artifacts_json),
    recalledMemoryIdsJson: str(row.recalled_memory_ids_json),
    traceId: nullableStr(row.trace_id),
    model: nullableStr(row.model),
    createdAt: str(row.created_at),
  };
}

function toMemory(row: Row): AgentMemoryRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    agentId: nullableStr(row.agent_id),
    scope: str(row.scope),
    category: str(row.category),
    content: str(row.content),
    sourceThreadId: nullableStr(row.source_thread_id),
    pinned: num(row.pinned),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toRun(row: Row): AgentRunRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    agentId: str(row.agent_id),
    threadId: str(row.thread_id),
    goal: str(row.goal),
    stepsJson: str(row.steps_json),
    status: str(row.status),
    createdAt: str(row.created_at),
    completedAt: nullableStr(row.completed_at),
  };
}

function toInstruction(row: Row): WorkspaceInstructionRow {
  return {
    workspaceId: str(row.workspace_id),
    scope: str(row.scope),
    content: str(row.content),
    updatedAt: str(row.updated_at),
  };
}

function toSkill(row: Row): WorkspaceSkillRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    trigger: str(row.trigger),
    body: str(row.body),
    enabled: num(row.enabled),
    createdAt: str(row.created_at),
  };
}

function toIssue(row: Row): WorkspaceIssueRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    key: str(row.key),
    title: str(row.title),
    status: str(row.status),
    priority: str(row.priority),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toDevice(row: Row): DeviceRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    userId: str(row.user_id),
    hostname: str(row.hostname),
    platform: str(row.platform),
    repo: nullableStr(row.repo),
    branch: nullableStr(row.branch),
    modelsJson: str(row.models_json),
    lastSeenAt: str(row.last_seen_at),
  };
}

function toPairingCode(row: Row): PairingCodeRow {
  return {
    id: str(row.id),
    codeHash: str(row.code_hash),
    userId: str(row.user_id),
    deviceName: str(row.device_name),
    platform: nullableStr(row.platform),
    createdAt: str(row.created_at),
    expiresAt: str(row.expires_at),
    redeemedAt: nullableStr(row.redeemed_at),
    redeemedSessionId: nullableStr(row.redeemed_session_id),
    failedAttempts: num(row.failed_attempts),
  };
}

function toPairedDevice(row: Row): PairedDeviceRow {
  return {
    id: str(row.id),
    userId: str(row.user_id),
    name: str(row.name),
    platform: nullableStr(row.platform),
    sessionId: nullableStr(row.session_id),
    pushToken: nullableStr(row.push_token),
    createdAt: str(row.created_at),
    lastSeenAt: str(row.last_seen_at),
    revokedAt: nullableStr(row.revoked_at),
  };
}

function toDeviceTask(row: Row): DeviceTaskRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    deviceId: str(row.device_id),
    action: str(row.action) as DeviceTaskAction,
    argsJson: str(row.args_json),
    status: str(row.status) as DeviceTaskStatus,
    createdBy: nullableStr(row.created_by),
    createdAt: str(row.created_at),
    startedAt: nullableStr(row.started_at),
    completedAt: nullableStr(row.completed_at),
    output: nullableStr(row.output),
    reason: nullableStr(row.reason),
    verdict: nullableStr(row.verdict) as DeviceTaskVerdict | null,
    signedTraceJson: nullableStr(row.signed_trace_json),
    signerPublicKeyPem: nullableStr(row.signer_public_key_pem),
    signerFingerprint: nullableStr(row.signer_fingerprint),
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
  stepUpRequired?: boolean;
  stepUpMethods?: string[];
  recordDigest?: string | null;
  quorumM?: number | null;
  quorumN?: number | null;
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

export interface CreateEvidenceBundleInput {
  id: string;
  workspaceId: string;
  bundleId?: string | null;
  bundleDigest: string;
  receiptCount: number;
  signerFingerprint?: string | null;
  bundleJson: string;
  publicKeyPem: string;
  createdBy?: string | null;
  createdAt: string;
}

export interface EvidenceBundleIngestResult {
  bundle: EvidenceBundleRow;
  /** True only when this call inserted the row (and its event) itself. */
  inserted: boolean;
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

export interface CreateDesktopEvidenceInput {
  id: string;
  workspaceId: string;
  threadId: string;
  kind: DesktopEvidenceKind;
  payloadJson: string;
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
  /** OIDC only: the nonce the eventual ID token must echo. */
  nonce?: string | null;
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

export interface CreateContactSubmissionInput {
  id: string;
  name: string;
  email: string;
  company: string | null;
  source: string;
  message: string;
  status: ContactDeliveryStatus;
  deliveryReason: string | null;
  ipHash: string | null;
  userAgent: string | null;
  createdAt: string;
}

export class Repository {
  /** Nesting depth for `transaction`; >0 means a SAVEPOINT is in use. */
  private transactionDepth = 0;

  readonly db: DatabaseSync;

  /**
   * The rows `recallMemories` ranks, keyed by workspace and agent. Every chat
   * turn needs this before the provider call, so the query sits directly on the
   * first-token path; the pool is dropped on any memory write.
   */
  private readonly memoryPool = new Map<string, { at: number; rows: AgentMemoryRow[] }>();

  constructor(dbPath: string) {
    if (isPostgresUrl(dbPath)) {
      // Opt-in Postgres store: DIRGHA_DATABASE_URL is a postgres:// DSN. The
      // facade exposes the same synchronous prepare/exec surface as node:sqlite.
      this.db = new PostgresStoreDatabase(dbPath) as unknown as DatabaseSync;
      return;
    }
    const resolved = dbPath === ":memory:" ? dbPath : resolve(dbPath);
    if (resolved !== ":memory:") mkdirSync(dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    migrate(this.db);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Synchronous transaction helper for multi-statement writes. A nested call
   * runs inside a SAVEPOINT so a helper that wraps its own writes (key
   * creation, for example) composes with a caller's transaction instead of
   * failing with "cannot start a transaction within a transaction".
   */
  transaction<T>(work: () => T): T {
    if (this.transactionDepth > 0) {
      const savepoint = `dirgha_sp_${this.transactionDepth}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      this.transactionDepth += 1;
      try {
        const result = work();
        this.db.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO ${savepoint}`);
          this.db.exec(`RELEASE ${savepoint}`);
        } catch {
          // savepoint already released
        }
        throw error;
      } finally {
        this.transactionDepth -= 1;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth = 1;
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // transaction already closed
      }
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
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

  /**
   * Persist a successful re-authentication on the session. The timestamp is the
   * only step-up state: a restart that reopens the same SQLite file keeps it,
   * and approval enforcement compares it against the configured TTL.
   */
  markSessionStepUp(id: string, at: string, method: string): void {
    this.db.prepare("UPDATE sessions SET step_up_at = ?, step_up_method = ? WHERE id = ?").run(at, method, id);
  }

  /** Revoke every live session for a user; returns how many were live. */
  revokeAllSessions(userId: string, at: string): number {
    const result = this.db
      .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .run(at, userId);
    return Number(result.changes);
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
    const current = this.memberRole(input.workspaceId, input.userId);
    this.db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role`,
      )
      .run(input.workspaceId, input.userId, input.role, input.createdAt);
    if (current && ROLE_RANK[input.role] < ROLE_RANK[current]) {
      this.revokeApiTokensForMember(input.workspaceId, input.userId, input.createdAt);
    }
    return { ...input } as MembershipRow;
  }

  removeMember(workspaceId: string, userId: string, at = new Date().toISOString()): number {
    const result = this.db
      .prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
      .run(workspaceId, userId);
    if (Number(result.changes) === 0) return 0;
    return this.revokeApiTokensForMember(workspaceId, userId, at);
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

  countMembers(workspaceId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS total FROM workspace_members WHERE workspace_id = ?")
      .get(workspaceId) as Row | undefined;
    return num(row?.total);
  }

  // ── workspace invites ────────────────────────────────────────────────────
  createInvite(input: WorkspaceInviteRow): WorkspaceInviteRow {
    this.db
      .prepare(
        `INSERT INTO workspace_invites (id, workspace_id, email, role, token_hash, token_prefix,
           created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.email,
        input.role,
        input.tokenHash,
        input.tokenPrefix,
        input.createdBy,
        input.createdAt,
        input.expiresAt,
      );
    return this.inviteById(input.id) as WorkspaceInviteRow;
  }

  inviteById(id: string): WorkspaceInviteRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_invites WHERE id = ?").get(id) as Row | undefined;
    return row ? toInvite(row) : undefined;
  }

  inviteByHash(tokenHash: string): WorkspaceInviteRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_invites WHERE token_hash = ?").get(tokenHash) as
      | Row
      | undefined;
    return row ? toInvite(row) : undefined;
  }

  /** Invites that could still be accepted right now, newest first. */
  listPendingInvites(workspaceId: string, nowIso: string): WorkspaceInviteRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workspace_invites
         WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(workspaceId, nowIso) as Row[];
    return rows.map(toInvite);
  }

  pendingInviteForEmail(workspaceId: string, email: string, nowIso: string): WorkspaceInviteRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM workspace_invites
         WHERE workspace_id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         LIMIT 1`,
      )
      .get(workspaceId, email, nowIso) as Row | undefined;
    return row ? toInvite(row) : undefined;
  }

  countPendingInvites(workspaceId: string, nowIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total FROM workspace_invites
         WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(workspaceId, nowIso) as Row | undefined;
    return num(row?.total);
  }

  revokeInvite(workspaceId: string, id: string, at: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE workspace_invites SET revoked_at = ?
         WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND accepted_at IS NULL`,
      )
      .run(at, id, workspaceId);
    return Number(result.changes) > 0;
  }

  /** Consume an invite exactly once. Returns undefined when another request won. */
  acceptInvite(id: string, at: string, userId: string): WorkspaceInviteRow | undefined {
    this.db
      .prepare(
        `UPDATE workspace_invites SET accepted_at = ?, accepted_by = ?
         WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
      )
      .run(at, userId, id, at);
    return this.inviteById(id);
  }

  // ── run records ──────────────────────────────────────────────────────────
  createRunRecord(input: Omit<RunRecordRow, "traceValid"> & { traceValid: boolean | null }): RunRecordRow {
    this.db
      .prepare(
        `INSERT INTO run_records (id, workspace_id, title, verdicts_json, trace_bundle_json,
           trace_public_key_pem, trace_valid, trace_reason, transcript, artifacts_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.title,
        input.verdictsJson,
        input.traceBundleJson ?? null,
        input.tracePublicKeyPem ?? null,
        input.traceValid === null ? null : input.traceValid ? 1 : 0,
        input.traceReason ?? null,
        input.transcript ?? null,
        input.artifactsJson,
        input.createdBy,
        input.createdAt,
      );
    return this.runRecordById(input.id) as RunRecordRow;
  }

  runRecordById(id: string): RunRecordRow | undefined {
    const row = this.db.prepare("SELECT * FROM run_records WHERE id = ?").get(id) as Row | undefined;
    return row ? toRunRecord(row) : undefined;
  }

  listRunRecords(
    workspaceId: string,
    limit = 50,
  ): Array<RunRecordRow & { commentCount: number; shareCount: number }> {
    const rows = this.db
      .prepare(
        `SELECT r.*,
           (SELECT COUNT(*) FROM run_comments c WHERE c.run_id = r.id) AS comment_count,
           (SELECT COUNT(*) FROM run_shares s
              WHERE s.run_id = r.id AND s.revoked_at IS NULL
                AND (s.expires_at IS NULL OR s.expires_at > ?)) AS share_count
         FROM run_records r WHERE r.workspace_id = ?
         ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
      )
      .all(new Date().toISOString(), workspaceId, Math.min(Math.max(limit, 1), 200)) as Row[];
    return rows.map((row) => ({
      ...toRunRecord(row),
      commentCount: num(row.comment_count),
      shareCount: num(row.share_count),
    }));
  }

  deleteRunRecord(workspaceId: string, id: string): boolean {
    const result = this.db.prepare("DELETE FROM run_records WHERE id = ? AND workspace_id = ?").run(id, workspaceId);
    return Number(result.changes) > 0;
  }

  // ── run shares ───────────────────────────────────────────────────────────
  createRunShare(input: RunShareRow): RunShareRow {
    this.db
      .prepare(
        `INSERT INTO run_shares (id, run_id, workspace_id, token_hash, token_prefix, redact, expires_at,
           created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.runId,
        input.workspaceId,
        input.tokenHash,
        input.tokenPrefix,
        input.redact,
        input.expiresAt,
        input.createdBy,
        input.createdAt,
      );
    return this.runShareById(input.id) as RunShareRow;
  }

  runShareById(id: string): RunShareRow | undefined {
    const row = this.db.prepare("SELECT * FROM run_shares WHERE id = ?").get(id) as Row | undefined;
    return row ? toRunShare(row) : undefined;
  }

  runShareByHash(tokenHash: string): RunShareRow | undefined {
    const row = this.db.prepare("SELECT * FROM run_shares WHERE token_hash = ?").get(tokenHash) as Row | undefined;
    return row ? toRunShare(row) : undefined;
  }

  listRunShares(runId: string): RunShareRow[] {
    const rows = this.db
      .prepare("SELECT * FROM run_shares WHERE run_id = ? ORDER BY created_at DESC")
      .all(runId) as Row[];
    return rows.map(toRunShare);
  }

  revokeRunShare(runId: string, id: string, at: string): boolean {
    const result = this.db
      .prepare("UPDATE run_shares SET revoked_at = ? WHERE id = ? AND run_id = ? AND revoked_at IS NULL")
      .run(at, id, runId);
    return Number(result.changes) > 0;
  }

  touchRunShare(id: string, at: string): void {
    this.db.prepare("UPDATE run_shares SET last_used_at = ? WHERE id = ?").run(at, id);
  }

  // ── comments ─────────────────────────────────────────────────────────────
  createRunComment(input: RunCommentRow): RunCommentRow {
    this.db
      .prepare(
        `INSERT INTO run_comments (id, run_id, workspace_id, target_kind, target_id, reply_to, body,
           author_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.runId,
        input.workspaceId,
        input.targetKind,
        input.targetId,
        input.replyTo,
        input.body,
        input.authorUserId,
        input.createdAt,
      );
    return this.runCommentById(input.id) as RunCommentRow;
  }

  runCommentById(id: string): RunCommentRow | undefined {
    const row = this.db.prepare("SELECT * FROM run_comments WHERE id = ?").get(id) as Row | undefined;
    return row ? toRunComment(row) : undefined;
  }

  listRunComments(runId: string): RunCommentRow[] {
    const rows = this.db
      .prepare("SELECT * FROM run_comments WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as Row[];
    return rows.map(toRunComment);
  }

  resolveRunComment(id: string, at: string, by: string): RunCommentRow | undefined {
    this.db
      .prepare("UPDATE run_comments SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL")
      .run(at, by, id);
    return this.runCommentById(id);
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

  /** Revoke every live token created by a member in one workspace. */
  revokeApiTokensForMember(workspaceId: string, userId: string, at: string): number {
    const result = this.db
      .prepare(
        "UPDATE api_tokens SET revoked_at = ? WHERE workspace_id = ? AND created_by = ? AND revoked_at IS NULL",
      )
      .run(at, workspaceId, userId);
    return Number(result.changes);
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
           ttl_seconds, requested_at, expires_at, status, requested_by, assignee_user_id, assignee_role, notify,
           kind, risk_level, resource_summary, diff_ref, context_ref, requester_kind, requester_label,
           step_up_required, step_up_methods_json, record_digest, quorum_m, quorum_n)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        input.assigneeUserId ?? null,
        input.assigneeRole ?? null,
        input.notify ?? "none",
        input.kind ?? "tool_action",
        input.riskLevel ?? "medium",
        input.resourceSummary ?? null,
        input.diffRef ?? null,
        input.contextRef ?? null,
        input.requesterKind ?? "agent",
        input.requesterLabel ?? null,
        input.stepUpRequired ? 1 : 0,
        JSON.stringify(input.stepUpMethods ?? []),
        input.recordDigest ?? null,
        input.quorumM ?? null,
        input.quorumN ?? null,
      );
    return this.approvalById(input.id) as ApprovalRow;
  }

  /** Record what happened to the routed notification; never touches the decision. */
  recordApprovalNotify(id: string, status: NotifyStatus, reason: string | null): void {
    this.db.prepare("UPDATE approvals SET notify_status = ?, notify_reason = ? WHERE id = ?").run(status, reason, id);
  }

  approvalById(id: string): ApprovalRow | undefined {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  listApprovals(
    workspaceId: string,
    opts?: { status?: ApprovalStatus; kind?: string; cancelled?: boolean; limit?: number },
  ): ApprovalRow[] {
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
    const clauses = ["workspace_id = ?"];
    const params: Array<string | number> = [workspaceId];
    if (opts?.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.kind) {
      clauses.push("kind = ?");
      params.push(opts.kind);
    }
    if (opts?.cancelled === true) clauses.push("cancelled_at IS NOT NULL");
    if (opts?.cancelled === false) clauses.push("cancelled_at IS NULL");
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM approvals WHERE ${clauses.join(" AND ")} ORDER BY requested_at DESC LIMIT ?`)
      .all(...params) as Row[];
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
    decisionIdempotencyKey?: string | null;
    decisionStepUpJson?: string | null;
    auditRef?: string | null;
    receiptRef?: string | null;
    recordDigest?: string | null;
  }): ApprovalRow | undefined {
    this.db
      .prepare(
        `UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?,
           decision_signature = ?, decision_ticket_json = ?, decision_idempotency_key = ?,
           decision_step_up_json = ?, audit_ref = ?, receipt_ref = ?, record_digest = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(
        input.status,
        input.decidedAt,
        input.decidedBy,
        input.decisionNote,
        input.decisionSignature,
        input.decisionTicketJson,
        input.decisionIdempotencyKey ?? null,
        input.decisionStepUpJson ?? null,
        input.auditRef ?? null,
        input.receiptRef ?? null,
        input.recordDigest ?? null,
        input.id,
      );
    return this.approvalById(input.id);
  }

  /** Cancel a pending approval. The legacy status column becomes 'refused'
   * while cancelled_at/cancelled_by carry the canonical cancellation. */
  cancelApproval(input: {
    id: string;
    cancelledAt: string;
    cancelledBy: string;
    cancelReason: string | null;
    cancelIdempotencyKey: string;
    auditRef: string;
    receiptRef: string;
    recordDigest: string;
  }): ApprovalRow | undefined {
    this.db
      .prepare(
        `UPDATE approvals SET status = 'refused', cancelled_at = ?, cancelled_by = ?,
           cancel_reason = ?, cancel_idempotency_key = ?, audit_ref = ?, receipt_ref = ?, record_digest = ?
         WHERE id = ? AND status = 'pending' AND cancelled_at IS NULL`,
      )
      .run(
        input.cancelledAt,
        input.cancelledBy,
        input.cancelReason,
        input.cancelIdempotencyKey,
        input.auditRef,
        input.receiptRef,
        input.recordDigest,
        input.id,
      );
    return this.approvalById(input.id);
  }

  /** Votes for one approval, oldest first. The quorum count is always read here. */
  approvalVotes(approvalId: string): ApprovalVoteRow[] {
    const rows = this.db
      .prepare("SELECT * FROM approval_votes WHERE approval_id = ? ORDER BY voted_at ASC, rowid ASC")
      .all(approvalId) as Row[];
    return rows.map(toApprovalVote);
  }

  /**
   * The vote that already consumed an S2 ticket nonce, if any. This is the
   * durable cross-approval replay ledger; callers check it inside the same
   * transaction that inserts the vote.
   */
  approvalVoteByTicketNonce(nonce: string): ApprovalVoteRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM approval_votes WHERE ticket_nonce = ? LIMIT 1")
      .get(nonce) as Row | undefined;
    return row ? toApprovalVote(row) : undefined;
  }

  /**
   * Persist one quorum vote. Returns undefined when the approver already voted
   * (the UNIQUE (approval_id, approver_id) constraint), so a replay can never
   * count twice. Callers run this inside `transaction` with the count.
   */
  recordApprovalVote(input: {
    id: string;
    workspaceId: string;
    approvalId: string;
    approverId: string;
    decision: "approve" | "deny";
    note: string | null;
    signature: string;
    ticketJson?: string | null;
    approverKeyFingerprint?: string | null;
    ticketNonce?: string | null;
    ticketVersion?: string | null;
    stepUpJson?: string | null;
    idempotencyKey?: string | null;
    votedAt: string;
  }): ApprovalVoteRow | undefined {
    const result = this.db
      .prepare(
        `INSERT INTO approval_votes (id, workspace_id, approval_id, approver_id, decision, note, signature,
           ticket_json, approver_key_fingerprint, ticket_nonce, ticket_version, step_up_json, idempotency_key, voted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (approval_id, approver_id) DO NOTHING`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.approvalId,
        input.approverId,
        input.decision,
        input.note,
        input.signature,
        input.ticketJson ?? null,
        input.approverKeyFingerprint ?? null,
        input.ticketNonce ?? null,
        input.ticketVersion ?? null,
        input.stepUpJson ?? null,
        input.idempotencyKey ?? null,
        input.votedAt,
      );
    if (Number(result.changes) === 0) return undefined;
    const row = this.db.prepare("SELECT * FROM approval_votes WHERE id = ?").get(input.id) as Row | undefined;
    return row ? toApprovalVote(row) : undefined;
  }

  setApprovalDigest(id: string, digest: string): void {
    this.db.prepare("UPDATE approvals SET record_digest = ? WHERE id = ?").run(digest, id);
  }

  // ── approval audit (append-only, hash-chained) ───────────────────────────
  appendApprovalAudit(input: {
    id: string;
    workspaceId: string;
    approvalId: string;
    action: ApprovalAuditRow["action"];
    actor: string;
    decisionStatus: string;
    reason: string | null;
    idempotencyKey: string | null;
    auditRef: string;
    receiptRef: string | null;
    payloadJson: string;
    createdAt: string;
  }): ApprovalAuditRow {
    const last = this.db
      .prepare(
        "SELECT entry_hash FROM approval_audit WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(input.workspaceId) as Row | undefined;
    const prevHash = last ? str(last.entry_hash) : "GENESIS";
    const entryHash = approvalAuditHash({ ...input, prevHash });
    this.db
      .prepare(
        `INSERT INTO approval_audit (id, workspace_id, approval_id, action, actor, decision_status, reason,
           idempotency_key, audit_ref, receipt_ref, payload_json, prev_hash, entry_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.approvalId,
        input.action,
        input.actor,
        input.decisionStatus,
        input.reason,
        input.idempotencyKey,
        input.auditRef,
        input.receiptRef,
        input.payloadJson,
        prevHash,
        entryHash,
        input.createdAt,
      );
    return this.approvalAuditById(input.id) as ApprovalAuditRow;
  }

  approvalAuditById(id: string): ApprovalAuditRow | undefined {
    const row = this.db.prepare("SELECT * FROM approval_audit WHERE id = ?").get(id) as Row | undefined;
    return row ? toApprovalAudit(row) : undefined;
  }

  listApprovalAudit(workspaceId: string, approvalId?: string): ApprovalAuditRow[] {
    const rows = approvalId
      ? (this.db
          .prepare(
            "SELECT * FROM approval_audit WHERE workspace_id = ? AND approval_id = ? ORDER BY rowid ASC",
          )
          .all(workspaceId, approvalId) as Row[])
      : (this.db
          .prepare("SELECT * FROM approval_audit WHERE workspace_id = ? ORDER BY rowid ASC")
          .all(workspaceId) as Row[]);
    return rows.map(toApprovalAudit);
  }

  verifyApprovalAudit(workspaceId: string): { valid: boolean; count: number; brokenAt?: string; reason?: string } {
    const rows = this.listApprovalAudit(workspaceId);
    let prev = "GENESIS";
    for (const row of rows) {
      if (row.prevHash !== prev) {
        return { valid: false, count: rows.length, brokenAt: row.id, reason: "prev_hash_mismatch" };
      }
      let expected: string;
      try {
        expected = approvalAuditHash({
          id: row.id,
          workspaceId: row.workspaceId,
          approvalId: row.approvalId,
          action: row.action,
          actor: row.actor,
          decisionStatus: row.decisionStatus,
          reason: row.reason,
          idempotencyKey: row.idempotencyKey,
          auditRef: row.auditRef,
          receiptRef: row.receiptRef,
          payloadJson: row.payloadJson,
          createdAt: row.createdAt,
          prevHash: row.prevHash,
        });
      } catch {
        return { valid: false, count: rows.length, brokenAt: row.id, reason: "unhashable_entry" };
      }
      if (row.entryHash !== expected) {
        return { valid: false, count: rows.length, brokenAt: row.id, reason: "hash_mismatch" };
      }
      prev = row.entryHash;
    }
    return { valid: true, count: rows.length };
  }

  /**
   * Expire every pending approval whose window closed. An approval that was
   * routed to nobody is recorded as `expired_unowned`, so the audit can show
   * that silence came from never having asked anyone.
   */
  expireApprovals(nowIso: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT id, assignee_user_id, assignee_role FROM approvals
         WHERE status = 'pending' AND expires_at <= ?`,
      )
      .all(nowIso) as Row[];
    if (rows.length === 0) return [];
    const statement = this.db.prepare(
      "UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
    );
    const ids: string[] = [];
    for (const row of rows) {
      const unowned = !nullableStr(row.assignee_user_id) && !nullableStr(row.assignee_role);
      statement.run(unowned ? "expired_unowned" : "expired", nowIso, str(row.id));
      ids.push(str(row.id));
    }
    return ids;
  }

  /**
   * Atomically claim one approved S2 approval for a single MCP tool execution.
   * Primary-key uniqueness guarantees two concurrent requests cannot both run.
   */
  redeemMcpApproval(input: {
    approvalId: string;
    workspaceId: string;
    tool: string;
    hostDigest: string;
    redeemedBy: string | null;
    redeemedAt: string;
  }): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO mcp_approval_redemptions
           (approval_id, workspace_id, tool, host_digest, redeemed_by, redeemed_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.approvalId,
        input.workspaceId,
        input.tool,
        input.hostDigest,
        input.redeemedBy,
        input.redeemedAt,
      );
    return Number(result.changes) > 0;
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

  // ── canonical evidence bundles ───────────────────────────────────────────
  private insertEvidenceBundle(input: CreateEvidenceBundleInput): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO evidence_bundles
          (id, workspace_id, bundle_id, bundle_digest, receipt_count, signer_fingerprint,
           bundle_json, public_key_pem, verified, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(workspace_id, bundle_digest) DO NOTHING`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.bundleId ?? null,
        input.bundleDigest,
        input.receiptCount,
        input.signerFingerprint ?? null,
        input.bundleJson,
        input.publicKeyPem,
        input.createdBy ?? null,
        input.createdAt,
      );
    return Number(result.changes) > 0;
  }

  /**
   * Insert a bundle and its ingestion event in one transaction. A failed
   * event write rolls the bundle back, so a 500 never leaves a persisted
   * bundle with no event, and a retry cannot lose the event. `inserted`
   * reports the actual insert outcome, which serialises concurrent writers:
   * exactly one caller inserts (and emits), the rest observe the duplicate.
   */
  ingestEvidenceBundle(
    input: CreateEvidenceBundleInput,
    event: { id: string; type: string; payloadJson: string; createdAt: string },
  ): EvidenceBundleIngestResult {
    return this.transaction(() => {
      const inserted = this.insertEvidenceBundle(input);
      const bundle = this.evidenceBundleByDigest(input.workspaceId, input.bundleDigest);
      if (!bundle) throw new Error("evidence bundle was not stored");
      if (inserted) {
        this.appendEvent({
          id: event.id,
          workspaceId: input.workspaceId,
          type: event.type,
          payloadJson: event.payloadJson,
          createdAt: event.createdAt,
        });
      }
      return { bundle, inserted };
    });
  }

  evidenceBundleById(id: string): EvidenceBundleRow | undefined {
    const row = this.db.prepare("SELECT * FROM evidence_bundles WHERE id = ?").get(id) as Row | undefined;
    return row ? toEvidenceBundle(row) : undefined;
  }

  evidenceBundleByDigest(workspaceId: string, bundleDigest: string): EvidenceBundleRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM evidence_bundles WHERE workspace_id = ? AND bundle_digest = ?")
      .get(workspaceId, bundleDigest) as Row | undefined;
    return row ? toEvidenceBundle(row) : undefined;
  }

  listEvidenceBundles(workspaceId: string, limit = 100): EvidenceBundleRow[] {
    const rows = this.db
      .prepare("SELECT * FROM evidence_bundles WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map(toEvidenceBundle);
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

  deletePublishedArtifact(workspaceId: string, slug: string): boolean {
    const result = this.db
      .prepare("DELETE FROM published_artifacts WHERE workspace_id = ? AND slug = ?")
      .run(workspaceId, slug);
    return Number(result.changes) > 0;
  }

  // ── desktop checkpoint / browser-proof evidence ──────────────────────────
  createDesktopEvidence(input: CreateDesktopEvidenceInput): DesktopEvidenceRow {
    if (!isDesktopEvidenceKind(input.kind)) {
      throw new Error(`Invalid desktop evidence kind: ${String(input.kind)}`);
    }
    if (Buffer.byteLength(input.payloadJson, "utf8") > DESKTOP_EVIDENCE_MAX_BYTES) {
      throw new Error("Desktop evidence payload exceeds 2 MB");
    }
    this.db
      .prepare(
        `INSERT INTO desktop_evidence (id, workspace_id, thread_id, kind, payload_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.threadId,
        input.kind,
        input.payloadJson,
        input.createdBy,
        input.createdAt,
      );
    return this.desktopEvidenceById(input.id) as DesktopEvidenceRow;
  }

  desktopEvidenceById(id: string): DesktopEvidenceRow | undefined {
    const row = this.db.prepare("SELECT * FROM desktop_evidence WHERE id = ?").get(id) as Row | undefined;
    return row ? toDesktopEvidence(row) : undefined;
  }

  listDesktopEvidence(
    workspaceId: string,
    opts: { threadId?: string; kind?: DesktopEvidenceKind; limit?: number } = {},
  ): DesktopEvidenceRow[] {
    const clauses = ["workspace_id = ?"];
    const params: Array<string | number> = [workspaceId];
    if (opts.threadId) {
      clauses.push("thread_id = ?");
      params.push(opts.threadId);
    }
    if (opts.kind) {
      clauses.push("kind = ?");
      params.push(opts.kind);
    }
    params.push(Math.min(Math.max(opts.limit ?? 100, 1), 500));
    const rows = this.db
      .prepare(
        `SELECT * FROM desktop_evidence WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params) as Row[];
    return rows.map(toDesktopEvidence);
  }

  // ── billing plans & orders ───────────────────────────────────────────────
  workspacePlan(workspaceId: string): WorkspacePlanRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_plans WHERE workspace_id = ?").get(workspaceId) as
      | Row
      | undefined;
    return row ? toWorkspacePlan(row) : undefined;
  }

  /** Every workspace has a plan row; create the community default on first read. */
  ensureWorkspacePlan(workspaceId: string, nowIso: string, seats = seatLimitForPlan("community")): WorkspacePlanRow {
    this.db
      .prepare(
        `INSERT INTO workspace_plans (workspace_id, plan, status, seats, updated_at)
         VALUES (?, 'community', 'active', ?, ?)
         ON CONFLICT(workspace_id) DO NOTHING`,
      )
      .run(workspaceId, seats, nowIso);
    this.expireWorkspacePlanIfDue(workspaceId, nowIso);
    return this.workspacePlan(workspaceId) as WorkspacePlanRow;
  }

  /**
   * A paid term that has lapsed is not an entitlement. Rather than trusting each
   * caller to compare `expires_at`, every read of a plan row runs this: the row
   * is downgraded to community and the expiry is cleared so the downgrade
   * happens once and cannot be resurrected by a later read.
   */
  expireWorkspacePlanIfDue(workspaceId: string, nowIso: string): WorkspacePlanRow | undefined {
    this.db
      .prepare(
        `UPDATE workspace_plans
            SET plan = 'community',
                status = 'expired',
                seats = ?,
                expires_at = NULL,
                updated_at = ?
          WHERE workspace_id = ? AND plan != 'community'
            AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .run(seatLimitForPlan("community"), nowIso, workspaceId, nowIso);
    return this.workspacePlan(workspaceId);
  }

  /** The plan row that a provider subscription belongs to, for lifecycle events. */
  workspacePlanByExternalSubscriptionId(provider: string, subscriptionId: string): WorkspacePlanRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM workspace_plans
          WHERE provider = ? AND external_subscription_id = ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(provider, subscriptionId) as Row | undefined;
    return row ? toWorkspacePlan(row) : undefined;
  }

  /** Fallback for lifecycle events that only name the customer. */
  workspacePlanByExternalCustomerId(provider: string, customerId: string): WorkspacePlanRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM workspace_plans
          WHERE provider = ? AND external_customer_id = ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(provider, customerId) as Row | undefined;
    return row ? toWorkspacePlan(row) : undefined;
  }

  /** Cancellation downgrades: paid seats go back to the community entitlement. */
  downgradeWorkspacePlan(input: {
    workspaceId: string;
    status: string;
    updatedAt: string;
  }): WorkspacePlanRow | undefined {
    this.db
      .prepare(
        `UPDATE workspace_plans
            SET plan = 'community',
                status = ?,
                seats = ?,
                expires_at = NULL,
                updated_at = ?
          WHERE workspace_id = ?`,
      )
      .run(input.status, seatLimitForPlan("community"), input.updatedAt, input.workspaceId);
    return this.workspacePlan(input.workspaceId);
  }

  upgradeWorkspacePlan(input: {
    workspaceId: string;
    plan: string;
    provider: string;
    externalCustomerId?: string | null;
    externalSubscriptionId?: string | null;
    seats?: number;
    /** Explicit term. `null` clears any term (a renewing subscription). */
    expiresAt?: string | null;
    updatedAt: string;
  }): WorkspacePlanRow {
    this.db
      .prepare(
        `INSERT INTO workspace_plans
           (workspace_id, plan, status, provider, external_customer_id, external_subscription_id, seats, expires_at, updated_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           plan = excluded.plan,
           status = 'active',
           provider = excluded.provider,
           external_customer_id = COALESCE(excluded.external_customer_id, workspace_plans.external_customer_id),
           external_subscription_id = COALESCE(excluded.external_subscription_id, workspace_plans.external_subscription_id),
           seats = excluded.seats,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.workspaceId,
        input.plan,
        input.provider,
        input.externalCustomerId ?? null,
        input.externalSubscriptionId ?? null,
        input.seats ?? seatLimitForPlan(input.plan),
        input.expiresAt ?? null,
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

  // ── hosted subscription entitlements ─────────────────────────────────────
  workspaceEntitlement(workspaceId: string): WorkspaceEntitlementRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_entitlements WHERE workspace_id = ?").get(workspaceId) as
      | Row
      | undefined;
    return row ? toWorkspaceEntitlement(row) : undefined;
  }

  workspaceEntitlementBySubscriptionId(
    provider: string,
    subscriptionId: string,
  ): WorkspaceEntitlementRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM workspace_entitlements
          WHERE provider = ? AND subscription_id = ? LIMIT 1`,
      )
      .get(provider, subscriptionId) as Row | undefined;
    return row ? toWorkspaceEntitlement(row) : undefined;
  }

  /** Every cached subscription, for the daily reconciliation sweep. */
  listWorkspaceEntitlementsWithSubscription(provider = "razorpay"): WorkspaceEntitlementRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workspace_entitlements
          WHERE provider = ? AND subscription_id IS NOT NULL
          ORDER BY updated_at ASC`,
      )
      .all(provider) as Row[];
    return rows.map(toWorkspaceEntitlement);
  }

  /**
   * Write the provider's state into the cache. `created_at` is preserved so the
   * row keeps the date the subscription started; everything Razorpay owns is
   * replaced outright, because a stale local opinion is the failure mode this
   * table exists to avoid.
   */
  upsertWorkspaceEntitlement(input: {
    workspaceId: string;
    provider?: string;
    plan: string;
    subscriptionId: string | null;
    providerStatus: string;
    currentEnd: string | null;
    paidCount: number;
    graceDays?: number;
    lastEventId?: string | null;
    lastSyncedAt?: string | null;
    updatedAt: string;
  }): WorkspaceEntitlementRow {
    this.db
      .prepare(
        `INSERT INTO workspace_entitlements
           (workspace_id, provider, plan, subscription_id, provider_status, current_end,
            paid_count, grace_days, last_event_id, last_synced_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           provider = excluded.provider,
           plan = excluded.plan,
           subscription_id = COALESCE(excluded.subscription_id, workspace_entitlements.subscription_id),
           provider_status = excluded.provider_status,
           current_end = excluded.current_end,
           paid_count = excluded.paid_count,
           grace_days = excluded.grace_days,
           last_event_id = COALESCE(excluded.last_event_id, workspace_entitlements.last_event_id),
           last_synced_at = COALESCE(excluded.last_synced_at, workspace_entitlements.last_synced_at),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.workspaceId,
        input.provider ?? "razorpay",
        input.plan,
        input.subscriptionId,
        input.providerStatus,
        input.currentEnd,
        Math.max(0, Math.trunc(input.paidCount)),
        Math.max(0, Math.trunc(input.graceDays ?? 2)),
        input.lastEventId ?? null,
        input.lastSyncedAt ?? null,
        input.updatedAt,
        input.updatedAt,
      );
    return this.workspaceEntitlement(input.workspaceId) as WorkspaceEntitlementRow;
  }

  // ── billing reconciliation audit (append-only) ───────────────────────────

  /** Append one reconciliation decision. There is deliberately no update/delete path. */
  recordBillingReconciliationAudit(input: BillingReconciliationAuditRow): BillingReconciliationAuditRow {
    this.db
      .prepare(
        `INSERT INTO billing_reconciliation_audit
           (id, run_id, workspace_id, provider, subscription_id, action, direction, reason,
            from_status, to_status, from_current_end, to_current_end, from_paid_count, to_paid_count,
            checked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.runId,
        input.workspaceId,
        input.provider,
        input.subscriptionId,
        input.action,
        input.direction,
        input.reason,
        input.fromStatus,
        input.toStatus,
        input.fromCurrentEnd,
        input.toCurrentEnd,
        input.fromPaidCount,
        input.toPaidCount,
        input.checkedAt,
        input.createdAt,
      );
    const row = this.db.prepare("SELECT * FROM billing_reconciliation_audit WHERE id = ?").get(input.id) as
      | Row
      | undefined;
    return row ? toBillingReconciliationAudit(row) : input;
  }

  /** Newest reconciliation decisions first, optionally narrowed to one workspace/subscription/action. */
  listBillingReconciliationAudit(
    opts: {
      workspaceId?: string;
      subscriptionId?: string;
      provider?: string;
      action?: BillingReconciliationAction;
      limit?: number;
    } = {},
  ): BillingReconciliationAuditRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.workspaceId) {
      clauses.push("workspace_id = ?");
      params.push(opts.workspaceId);
    }
    if (opts.subscriptionId) {
      clauses.push("subscription_id = ?");
      params.push(opts.subscriptionId);
    }
    if (opts.provider) {
      clauses.push("provider = ?");
      params.push(opts.provider);
    }
    if (opts.action) {
      clauses.push("action = ?");
      params.push(opts.action);
    }
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM billing_reconciliation_audit ${where}
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit) as Row[];
    return rows.map(toBillingReconciliationAudit);
  }

  // ── events ───────────────────────────────────────────────────────────────
  appendEvent(input: { id: string; workspaceId: string; type: string; payloadJson: string; createdAt: string }): EventRow {
    return this.transaction(() => {
      // The per-workspace counter only ever increases, so an export
      // checkpoint on `seq` survives retention purges and rowid reuse.
      const counter = this.db
        .prepare(
          `INSERT INTO event_sequences (workspace_id, last_seq) VALUES (?, 1)
           ON CONFLICT(workspace_id) DO UPDATE SET last_seq = event_sequences.last_seq + 1
           RETURNING last_seq`,
        )
        .get(input.workspaceId) as Row | undefined;
      const seq = num(counter?.last_seq);
      this.db
        .prepare("INSERT INTO events (id, workspace_id, type, payload_json, created_at, seq) VALUES (?, ?, ?, ?, ?, ?)")
        .run(input.id, input.workspaceId, input.type, input.payloadJson, input.createdAt, seq);
      return {
        id: input.id,
        workspaceId: input.workspaceId,
        type: input.type,
        payloadJson: input.payloadJson,
        createdAt: input.createdAt,
        seq,
      };
    });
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
      seq: num(row.seq),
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
        `INSERT INTO oauth_states (state_hash, provider, code_verifier, redirect_uri, redirect_after, created_at, expires_at, nonce)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.stateHash,
        input.provider,
        input.codeVerifier,
        input.redirectUri,
        input.redirectAfter ?? null,
        input.createdAt,
        input.expiresAt,
        input.nonce ?? null,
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

  // ── OIDC role grants & back-channel logout ───────────────────────────────
  listOidcRoleGrants(userId: string): OidcRoleGrantRow[] {
    const rows = this.db
      .prepare("SELECT * FROM oidc_role_grants WHERE user_id = ? ORDER BY created_at ASC")
      .all(userId) as Row[];
    return rows.map((row) => ({
      workspaceId: str(row.workspace_id),
      userId: str(row.user_id),
      role: str(row.role) as Role,
      groupName: nullableStr(row.group_name),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
    }));
  }

  saveOidcRoleGrant(input: {
    workspaceId: string;
    userId: string;
    role: Role;
    group: string | null;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO oidc_role_grants (workspace_id, user_id, role, group_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, user_id)
         DO UPDATE SET role = excluded.role, group_name = excluded.group_name, updated_at = excluded.updated_at`,
      )
      .run(input.workspaceId, input.userId, input.role, input.group, input.updatedAt, input.updatedAt);
  }

  deleteOidcRoleGrant(workspaceId: string, userId: string): void {
    this.db
      .prepare("DELETE FROM oidc_role_grants WHERE workspace_id = ? AND user_id = ?")
      .run(workspaceId, userId);
  }

  /** `false` when this `jti` was already processed, so a replayed logout is a no-op. */
  recordOidcLogout(input: {
    id: string;
    issuer: string;
    subject: string | null;
    sessionId: string | null;
    jwtId: string;
    revokedSessions: number;
    receivedAt: string;
  }): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO oidc_logout_events (id, issuer, subject, session_id, jwt_id, revoked_sessions, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.issuer,
        input.subject,
        input.sessionId,
        input.jwtId,
        input.revokedSessions,
        input.receivedAt,
      );
    return Number(result.changes) > 0;
  }

  updateOidcLogoutRevokedCount(jwtId: string, revokedSessions: number): void {
    this.db
      .prepare("UPDATE oidc_logout_events SET revoked_sessions = ? WHERE jwt_id = ?")
      .run(revokedSessions, jwtId);
  }

  oidcLogoutsForSubject(issuer: string, subject: string): OidcLogoutEventRow[] {
    const rows = this.db
      .prepare("SELECT * FROM oidc_logout_events WHERE issuer = ? AND subject = ? ORDER BY received_at DESC")
      .all(issuer, subject) as Row[];
    return rows.map((row) => ({
      id: str(row.id),
      issuer: str(row.issuer),
      subject: nullableStr(row.subject),
      sessionId: nullableStr(row.session_id),
      jwtId: str(row.jwt_id),
      revokedSessions: Number(row.revoked_sessions ?? 0),
      receivedAt: str(row.received_at),
    }));
  }

  // ── SAML assertion replay ledger ─────────────────────────────────────────
  /**
   * Claim a SAML assertion ID exactly once. Returns `false` when the ID was
   * already consumed, so a replayed assertion can never mint a second session.
   * Expired rows are pruned first: an assertion past its own NotOnOrAfter is
   * refused by validation anyway, so its ID no longer needs to be retained.
   */
  claimSamlAssertion(input: {
    assertionId: string;
    issuer: string;
    subject: string | null;
    expiresAt: string;
    consumedAt: string;
  }): boolean {
    this.db.prepare("DELETE FROM saml_assertions WHERE expires_at <= ?").run(input.consumedAt);
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO saml_assertions (assertion_id, issuer, subject, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.assertionId, input.issuer, input.subject, input.expiresAt, input.consumedAt);
    return Number(result.changes) > 0;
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
  insertLead(input: {
    id: string;
    email: string;
    source: string;
    createdAt: string;
    interests?: LeadInterest[];
    confirmTokenHash?: string | null;
    tokenExpiresAt?: string | null;
  }): {
    lead: LeadRow;
    created: boolean;
  } {
    const result = this.db
      .prepare(
        `INSERT INTO leads (id, email, source, created_at, confirmation, confirmation_reason,
           interests_json, status, confirm_token_hash, token_expires_at)
         VALUES (?, ?, ?, ?, 'skipped', 'pending', ?, 'pending', ?, ?)
         ON CONFLICT(email, source) DO NOTHING`,
      )
      .run(
        input.id,
        input.email,
        input.source,
        input.createdAt,
        JSON.stringify(input.interests ?? ["security", "releases"]),
        input.confirmTokenHash ?? null,
        input.tokenExpiresAt ?? null,
      );
    const lead = this.leadByEmailAndSource(input.email, input.source) as LeadRow;
    return { lead, created: Number(result.changes) > 0 };
  }

  leadByEmailAndSource(email: string, source: string): LeadRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM leads WHERE email = ? AND source = ?")
      .get(email, source) as Row | undefined;
    return row ? toLead(row) : undefined;
  }

  leadByTokenHash(tokenHash: string): LeadRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM leads WHERE confirm_token_hash = ?")
      .get(tokenHash) as Row | undefined;
    return row ? toLead(row) : undefined;
  }

  recordLeadConfirmation(id: string, confirmation: LeadConfirmation, reason: string | null): LeadRow | undefined {
    this.db
      .prepare("UPDATE leads SET confirmation = ?, confirmation_reason = ? WHERE id = ?")
      .run(confirmation, reason, id);
    const row = this.db.prepare("SELECT * FROM leads WHERE id = ?").get(id) as Row | undefined;
    return row ? toLead(row) : undefined;
  }

  /** Apply a consent-state transition; undefined fields stay untouched, null clears. */
  updateLeadConsent(
    id: string,
    input: {
      status?: LeadStatus;
      interests?: LeadInterest[];
      confirmTokenHash?: string | null;
      tokenExpiresAt?: string | null;
      confirmedAt?: string | null;
      unsubscribedAt?: string | null;
      confirmation?: LeadConfirmation;
      confirmationReason?: string | null;
    },
  ): LeadRow | undefined {
    const assignments: string[] = [];
    const values: Array<string | null> = [];
    if (input.status !== undefined) {
      assignments.push("status = ?");
      values.push(input.status);
    }
    if (input.interests !== undefined) {
      assignments.push("interests_json = ?");
      values.push(JSON.stringify(input.interests));
    }
    if (input.confirmTokenHash !== undefined) {
      assignments.push("confirm_token_hash = ?");
      values.push(input.confirmTokenHash);
    }
    if (input.tokenExpiresAt !== undefined) {
      assignments.push("token_expires_at = ?");
      values.push(input.tokenExpiresAt);
    }
    if (input.confirmedAt !== undefined) {
      assignments.push("confirmed_at = ?");
      values.push(input.confirmedAt);
    }
    if (input.unsubscribedAt !== undefined) {
      assignments.push("unsubscribed_at = ?");
      values.push(input.unsubscribedAt);
    }
    if (input.confirmation !== undefined) {
      assignments.push("confirmation = ?");
      values.push(input.confirmation);
    }
    if (input.confirmationReason !== undefined) {
      assignments.push("confirmation_reason = ?");
      values.push(input.confirmationReason);
    }
    if (assignments.length > 0) {
      this.db.prepare(`UPDATE leads SET ${assignments.join(", ")} WHERE id = ?`).run(...values, id);
    }
    const row = this.db.prepare("SELECT * FROM leads WHERE id = ?").get(id) as Row | undefined;
    return row ? toLead(row) : undefined;
  }

  updateLeadInterests(id: string, interests: LeadInterest[]): LeadRow | undefined {
    return this.updateLeadConsent(id, { interests });
  }

  countLeads(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS total FROM leads").get() as Row | undefined;
    return num(row?.total);
  }

  // ── contact submissions ──────────────────────────────────────────────────
  /**
   * Store the submission before any delivery is attempted. The row is the retry
   * queue and the audit record: `status` starts at 'pending' (or 'spam' for a
   * rejected bot) and delivery never changes the submitted fields.
   */
  insertContactSubmission(input: CreateContactSubmissionInput): ContactSubmissionRow {
    this.db
      .prepare(
        `INSERT INTO contact_submissions (id, name, email, company, source, message, status, attempts,
           delivery_reason, ip_hash, user_agent, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.name,
        input.email,
        input.company,
        input.source,
        input.message,
        input.status,
        input.deliveryReason,
        input.ipHash,
        input.userAgent,
        input.createdAt,
        input.createdAt,
      );
    return this.contactSubmissionById(input.id) as ContactSubmissionRow;
  }

  contactSubmissionById(id: string): ContactSubmissionRow | undefined {
    const row = this.db.prepare("SELECT * FROM contact_submissions WHERE id = ?").get(id) as Row | undefined;
    return row ? toContactSubmission(row) : undefined;
  }

  /** Submissions whose webhook delivery has not succeeded yet, oldest first. */
  pendingContactSubmissions(limit = 20): ContactSubmissionRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM contact_submissions
         WHERE status IN ('pending','failed')
         ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(Math.min(Math.max(limit, 1), 200)) as Row[];
    return rows.map(toContactSubmission);
  }

  /**
   * Record one delivery attempt. `status` is the outcome and `reason` a bounded
   * code such as `http_500` — never a URL, a response body or a secret.
   */
  recordContactDelivery(
    id: string,
    status: Exclude<ContactDeliveryStatus, "pending" | "spam">,
    reason: string | null,
    at: string,
  ): ContactSubmissionRow | undefined {
    this.db
      .prepare(
        `UPDATE contact_submissions SET status = ?, delivery_reason = ?, attempts = attempts + 1,
           updated_at = ? WHERE id = ?`,
      )
      .run(status, reason, at, id);
    return this.contactSubmissionById(id);
  }

  countContactSubmissions(status?: ContactDeliveryStatus): number {
    const row = status
      ? (this.db.prepare("SELECT COUNT(*) AS total FROM contact_submissions WHERE status = ?").get(status) as
          | Row
          | undefined)
      : (this.db.prepare("SELECT COUNT(*) AS total FROM contact_submissions").get() as Row | undefined);
    return num(row?.total);
  }

  // ── durable agents ───────────────────────────────────────────────────────
  createAgent(input: {
    id: string;
    workspaceId: string;
    name: string;
    role: string;
    systemPrompt: string;
    model: string;
    createdAt: string;
  }): AgentRow {
    this.db
      .prepare(
        `INSERT INTO agents (id, workspace_id, name, role, system_prompt, model, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'idle', ?)`,
      )
      .run(input.id, input.workspaceId, input.name, input.role, input.systemPrompt, input.model, input.createdAt);
    return this.agentById(input.id) as AgentRow;
  }

  agentById(id: string): AgentRow | undefined {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as Row | undefined;
    return row ? toAgent(row) : undefined;
  }

  listAgents(workspaceId: string): AgentRow[] {
    const rows = this.db
      .prepare("SELECT * FROM agents WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(workspaceId) as Row[];
    return rows.map(toAgent);
  }

  /** Seed the three Dirgha-native agents once per workspace, on first access. */
  ensureDefaultAgents(workspaceId: string, nowIso: string): AgentRow[] {
    const row = this.db
      .prepare("SELECT COUNT(*) AS total FROM agents WHERE workspace_id = ?")
      .get(workspaceId) as Row | undefined;
    if (num(row?.total) === 0) {
      for (const agent of DEFAULT_AGENTS) {
        this.createAgent({
          id: newId("agt"),
          workspaceId,
          name: agent.name,
          role: agent.role,
          systemPrompt: agent.systemPrompt,
          model: agent.model,
          createdAt: nowIso,
        });
      }
    }
    return this.listAgents(workspaceId);
  }

  updateAgent(
    workspaceId: string,
    id: string,
    patch: { name?: string; role?: string; systemPrompt?: string; model?: string; status?: string; lastActiveAt?: string | null },
  ): AgentRow | undefined {
    const existing = this.agentById(id);
    if (!existing || existing.workspaceId !== workspaceId) return undefined;
    this.db
      .prepare(
        `UPDATE agents SET name = ?, role = ?, system_prompt = ?, model = ?, status = ?, last_active_at = ?
         WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.role ?? existing.role,
        patch.systemPrompt ?? existing.systemPrompt,
        patch.model ?? existing.model,
        patch.status ?? existing.status,
        patch.lastActiveAt === undefined ? existing.lastActiveAt : patch.lastActiveAt,
        id,
        workspaceId,
      );
    return this.agentById(id);
  }

  touchAgent(id: string, at: string): void {
    this.db.prepare("UPDATE agents SET last_active_at = ?, status = 'active' WHERE id = ?").run(at, id);
  }

  deleteAgent(workspaceId: string, id: string): boolean {
    const result = this.db.prepare("DELETE FROM agents WHERE id = ? AND workspace_id = ?").run(id, workspaceId);
    return Number(result.changes) > 0;
  }

  // ── durable threads & messages ───────────────────────────────────────────
  createThread(input: {
    id: string;
    workspaceId: string;
    agentId: string;
    title: string;
    createdAt: string;
  }): AgentThreadRow {
    this.db
      .prepare(
        `INSERT INTO agent_threads (id, workspace_id, agent_id, title, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(input.id, input.workspaceId, input.agentId, input.title, input.createdAt, input.createdAt);
    return this.threadById(input.id) as AgentThreadRow;
  }

  threadById(id: string): AgentThreadRow | undefined {
    const row = this.db.prepare("SELECT * FROM agent_threads WHERE id = ?").get(id) as Row | undefined;
    return row ? toThread(row) : undefined;
  }

  listThreads(workspaceId: string): Array<AgentThreadRow & { messageCount: number }> {
    const rows = this.db
      .prepare(
        `SELECT t.*, COUNT(m.id) AS message_count FROM agent_threads t
         LEFT JOIN agent_messages m ON m.thread_id = t.id
         WHERE t.workspace_id = ?
         GROUP BY t.id
         ORDER BY t.updated_at DESC, t.rowid DESC`,
      )
      .all(workspaceId) as Row[];
    return rows.map((row) => ({ ...toThread(row), messageCount: num(row.message_count) }));
  }

  touchThread(id: string, at: string): void {
    this.db.prepare("UPDATE agent_threads SET updated_at = ? WHERE id = ?").run(at, id);
  }

  /** Rename a thread. Scoped by workspace so a thread id alone cannot reach across tenants. */
  renameThread(workspaceId: string, id: string, title: string, at: string): boolean {
    const result = this.db
      .prepare("UPDATE agent_threads SET title = ?, updated_at = ? WHERE id = ? AND workspace_id = ?")
      .run(title, at, id, workspaceId);
    return Number(result.changes) > 0;
  }

  deleteThread(workspaceId: string, id: string): boolean {
    return this.transaction(() => {
      const thread = this.db.prepare("SELECT workspace_id FROM agent_threads WHERE id = ?").get(id) as
        | { workspace_id: string }
        | undefined;
      if (!thread || thread.workspace_id !== workspaceId) return false;
      this.db.prepare("DELETE FROM agent_messages WHERE thread_id = ?").run(id);
      const result = this.db.prepare("DELETE FROM agent_threads WHERE id = ? AND workspace_id = ?").run(id, workspaceId);
      return Number(result.changes) > 0;
    });
  }

  createMessage(input: {
    id: string;
    threadId: string;
    workspaceId: string;
    role: string;
    content: string;
    toolCallsJson?: string;
    artifactsJson?: string;
    recalledMemoryIdsJson?: string;
    traceId?: string | null;
    model?: string | null;
    createdAt: string;
  }): AgentMessageRow {
    this.db
      .prepare(
        `INSERT INTO agent_messages
           (id, thread_id, workspace_id, role, content, tool_calls_json, artifacts_json,
            recalled_memory_ids_json, trace_id, model, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.threadId,
        input.workspaceId,
        input.role,
        input.content,
        input.toolCallsJson ?? "[]",
        input.artifactsJson ?? "[]",
        input.recalledMemoryIdsJson ?? "[]",
        input.traceId ?? null,
        input.model ?? null,
        input.createdAt,
      );
    return this.messageById(input.id) as AgentMessageRow;
  }

  messageById(id: string): AgentMessageRow | undefined {
    const row = this.db.prepare("SELECT * FROM agent_messages WHERE id = ?").get(id) as Row | undefined;
    return row ? toMessage(row) : undefined;
  }

  /** Chronological history; `limit` keeps the most recent turns. */
  listThreadMessages(threadId: string, limit = 200): AgentMessageRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT *, rowid AS _rowid FROM agent_messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         ) ORDER BY created_at ASC, _rowid ASC`,
      )
      .all(threadId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map(toMessage);
  }

  // ── durable memories ─────────────────────────────────────────────────────
  createMemory(input: {
    id: string;
    workspaceId: string;
    agentId?: string | null;
    scope?: string;
    category?: string;
    content: string;
    sourceThreadId?: string | null;
    pinned?: number;
    createdAt: string;
  }): AgentMemoryRow {
    this.db
      .prepare(
        `INSERT INTO agent_memories
           (id, workspace_id, agent_id, scope, category, content, source_thread_id, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.agentId ?? null,
        input.scope ?? "workspace",
        input.category ?? "fact",
        input.content,
        input.sourceThreadId ?? null,
        input.pinned ?? 0,
        input.createdAt,
        input.createdAt,
      );
    this.forgetMemoryPool(input.workspaceId);
    return this.memoryById(input.id) as AgentMemoryRow;
  }

  memoryById(id: string): AgentMemoryRow | undefined {
    const row = this.db.prepare("SELECT * FROM agent_memories WHERE id = ?").get(id) as Row | undefined;
    return row ? toMemory(row) : undefined;
  }

  /** Case-insensitive dedupe key for automatic memory writes. */
  findMemoryByContent(workspaceId: string, content: string, category?: string): AgentMemoryRow | undefined {
    const sql = category
      ? `SELECT * FROM agent_memories WHERE workspace_id = ? AND lower(trim(content)) = lower(trim(?)) AND category = ? LIMIT 1`
      : `SELECT * FROM agent_memories WHERE workspace_id = ? AND lower(trim(content)) = lower(trim(?)) LIMIT 1`;
    const row = (category
      ? this.db.prepare(sql).get(workspaceId, content, category)
      : this.db.prepare(sql).get(workspaceId, content)) as Row | undefined;
    return row ? toMemory(row) : undefined;
  }

  listMemories(
    workspaceId: string,
    opts?: { q?: string; scope?: string; category?: string; limit?: number },
  ): AgentMemoryRow[] {
    const clauses = ["workspace_id = ?"];
    const params: Array<string | number> = [workspaceId];
    if (opts?.scope && opts.scope !== "all") {
      clauses.push("scope = ?");
      params.push(opts.scope);
    }
    if (opts?.category && opts.category !== "all") {
      if (opts.category === "pinned") clauses.push("pinned = 1");
      else {
        clauses.push("category = ?");
        params.push(opts.category);
      }
    }
    if (opts?.q) {
      const terms = opts.q.split(/\s+/).map((t) => t.trim()).filter((t) => t.length > 0).slice(0, 12);
      for (const term of terms) {
        clauses.push("(lower(content) LIKE ? OR lower(category) LIKE ?)");
        params.push(`%${term.toLowerCase()}%`, `%${term.toLowerCase()}%`);
      }
    }
    params.push(Math.min(Math.max(opts?.limit ?? 200, 1), 500));
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_memories WHERE ${clauses.join(" AND ")}
         ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params) as Row[];
    return rows.map(toMemory);
  }

  /**
   * Recall for a turn: every pinned workspace/agent memory first, then the
   * best keyword matches. Capped at `limit` (12 by default) and deduplicated.
   */
  recallMemories(workspaceId: string, agentId: string, query: string, limit = 12): AgentMemoryRow[] {
    const key = `${workspaceId}|${agentId}`;
    const cached = this.memoryPool.get(key);
    let memories: AgentMemoryRow[];
    if (cached && Date.now() - cached.at < MEMORY_POOL_TTL_MS) {
      memories = cached.rows;
    } else {
      const rows = this.db
        .prepare(
          `SELECT * FROM agent_memories
           WHERE workspace_id = ? AND (pinned = 1 OR agent_id = ? OR scope = 'workspace')
           ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT 400`,
        )
        .all(workspaceId, agentId) as Row[];
      memories = rows.map(toMemory);
      this.memoryPool.set(key, { at: Date.now(), rows: memories });
    }
    const seen = new Set<string>();
    const pinned: AgentMemoryRow[] = [];
    for (const memory of memories) {
      if (seen.has(memory.id)) continue;
      if (memory.pinned === 1) {
        seen.add(memory.id);
        pinned.push(memory);
      }
    }
    const stop = new Set([
      "the", "and", "for", "with", "that", "this", "does", "does", "our", "you", "your", "are", "was", "were",
      "what", "which", "when", "where", "who", "how", "tell", "please", "about", "from", "have", "has", "had",
      "its", "it's", "was", "is", "an", "a", "to", "of", "in", "on", "at", "be", "we", "us", "use", "used",
    ]);
    const tokens = query
      .toLowerCase()
      .split(/[^a-z0-9_+#.-]+/)
      .map((t) => t.replace(/^[.#+-]+|[.#+-]+$/g, ""))
      .filter((t) => t.length >= 3 && !stop.has(t));
    const ranked = memories
      .filter((m) => !seen.has(m.id))
      .map((memory) => {
        const haystack = `${memory.content} ${memory.category} ${memory.scope}`.toLowerCase();
        let score = 0;
        for (const token of tokens) if (haystack.includes(token)) score += token.length >= 5 ? 2 : 1;
        return { memory, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.memory.updatedAt.localeCompare(a.memory.updatedAt));
    for (const entry of ranked) {
      if (pinned.length >= limit) break;
      if (!seen.has(entry.memory.id)) {
        seen.add(entry.memory.id);
        pinned.push(entry.memory);
      }
    }
    return pinned.slice(0, limit);
  }

  updateMemory(
    workspaceId: string,
    id: string,
    patch: { content?: string; category?: string; scope?: string; pinned?: number; agentId?: string | null },
  ): AgentMemoryRow | undefined {
    const existing = this.memoryById(id);
    if (!existing || existing.workspaceId !== workspaceId) return undefined;
    this.db
      .prepare(
        `UPDATE agent_memories SET content = ?, category = ?, scope = ?, pinned = ?, agent_id = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        patch.content ?? existing.content,
        patch.category ?? existing.category,
        patch.scope ?? existing.scope,
        patch.pinned === undefined ? existing.pinned : patch.pinned ? 1 : 0,
        patch.agentId === undefined ? existing.agentId : patch.agentId,
        new Date().toISOString(),
        id,
        workspaceId,
      );
    this.forgetMemoryPool(workspaceId);
    return this.memoryById(id);
  }

  deleteMemory(workspaceId: string, id: string): boolean {
    const result = this.db.prepare("DELETE FROM agent_memories WHERE id = ? AND workspace_id = ?").run(id, workspaceId);
    this.forgetMemoryPool(workspaceId);
    return Number(result.changes) > 0;
  }

  /** Drop every cached memory pool that could contain `workspaceId`. */
  private forgetMemoryPool(workspaceId: string): void {
    const prefix = `${workspaceId}|`;
    for (const key of this.memoryPool.keys()) {
      if (key.startsWith(prefix)) this.memoryPool.delete(key);
    }
  }

  // ── durable run log ──────────────────────────────────────────────────────
  createRun(input: {
    id: string;
    workspaceId: string;
    agentId: string;
    threadId: string;
    goal: string;
    stepsJson?: string;
    status?: string;
    createdAt: string;
    completedAt?: string | null;
  }): AgentRunRow {
    this.db
      .prepare(
        `INSERT INTO agent_runs
           (id, workspace_id, agent_id, thread_id, goal, steps_json, status, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.agentId,
        input.threadId,
        input.goal,
        input.stepsJson ?? "[]",
        input.status ?? "completed",
        input.createdAt,
        input.completedAt ?? input.createdAt,
      );
    return this.runById(input.id) as AgentRunRow;
  }

  runById(id: string): AgentRunRow | undefined {
    const row = this.db.prepare("SELECT * FROM agent_runs WHERE id = ?").get(id) as Row | undefined;
    return row ? toRun(row) : undefined;
  }

  listRuns(workspaceId: string, limit = 100): AgentRunRow[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_runs WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map(toRun);
  }

  // ── real settings state ──────────────────────────────────────────────────
  listInstructions(workspaceId: string): WorkspaceInstructionRow[] {
    const rows = this.db
      .prepare("SELECT * FROM workspace_instructions WHERE workspace_id = ? ORDER BY scope ASC")
      .all(workspaceId) as Row[];
    return rows.map(toInstruction);
  }

  saveInstruction(workspaceId: string, scope: string, content: string, updatedAt: string): WorkspaceInstructionRow {
    this.db
      .prepare(
        `INSERT INTO workspace_instructions (workspace_id, scope, content, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, scope) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
      )
      .run(workspaceId, scope, content, updatedAt);
    const row = this.db
      .prepare("SELECT * FROM workspace_instructions WHERE workspace_id = ? AND scope = ?")
      .get(workspaceId, scope) as Row;
    return toInstruction(row);
  }

  listSkills(workspaceId: string): WorkspaceSkillRow[] {
    const rows = this.db
      .prepare("SELECT * FROM workspace_skills WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(workspaceId) as Row[];
    return rows.map(toSkill);
  }

  createSkill(input: {
    id: string;
    workspaceId: string;
    name: string;
    trigger: string;
    body: string;
    createdAt: string;
  }): WorkspaceSkillRow {
    this.db
      .prepare(
        `INSERT INTO workspace_skills (id, workspace_id, name, trigger, body, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(input.id, input.workspaceId, input.name, input.trigger, input.body, input.createdAt);
    const row = this.db.prepare("SELECT * FROM workspace_skills WHERE id = ?").get(input.id) as Row;
    return toSkill(row);
  }

  updateSkill(workspaceId: string, id: string, patch: { name?: string; trigger?: string; body?: string; enabled?: number }): WorkspaceSkillRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_skills WHERE id = ? AND workspace_id = ?").get(id, workspaceId) as
      | Row
      | undefined;
    if (!row) return undefined;
    const current = toSkill(row);
    this.db
      .prepare("UPDATE workspace_skills SET name = ?, trigger = ?, body = ?, enabled = ? WHERE id = ? AND workspace_id = ?")
      .run(
        patch.name ?? current.name,
        patch.trigger ?? current.trigger,
        patch.body ?? current.body,
        patch.enabled === undefined ? current.enabled : patch.enabled ? 1 : 0,
        id,
        workspaceId,
      );
    const updated = this.db.prepare("SELECT * FROM workspace_skills WHERE id = ?").get(id) as Row;
    return toSkill(updated);
  }

  deleteSkill(workspaceId: string, id: string): boolean {
    const result = this.db.prepare("DELETE FROM workspace_skills WHERE id = ? AND workspace_id = ?").run(id, workspaceId);
    return Number(result.changes) > 0;
  }

  listIssues(workspaceId: string): WorkspaceIssueRow[] {
    const rows = this.db
      .prepare("SELECT * FROM workspace_issues WHERE workspace_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 500")
      .all(workspaceId) as Row[];
    return rows.map(toIssue);
  }

  createIssue(input: {
    id: string;
    workspaceId: string;
    key: string;
    title: string;
    status?: string;
    priority?: string;
    createdAt: string;
  }): WorkspaceIssueRow {
    this.db
      .prepare(
        `INSERT INTO workspace_issues (id, workspace_id, key, title, status, priority, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.key,
        input.title,
        input.status ?? "todo",
        input.priority ?? "medium",
        input.createdAt,
        input.createdAt,
      );
    const row = this.db.prepare("SELECT * FROM workspace_issues WHERE id = ?").get(input.id) as Row;
    return toIssue(row);
  }

  updateIssue(
    workspaceId: string,
    id: string,
    patch: { title?: string; status?: string; priority?: string },
    updatedAt: string,
  ): WorkspaceIssueRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_issues WHERE id = ? AND workspace_id = ?").get(id, workspaceId) as
      | Row
      | undefined;
    if (!row) return undefined;
    const current = toIssue(row);
    this.db
      .prepare("UPDATE workspace_issues SET title = ?, status = ?, priority = ?, updated_at = ? WHERE id = ? AND workspace_id = ?")
      .run(
        patch.title ?? current.title,
        patch.status ?? current.status,
        patch.priority ?? current.priority,
        updatedAt,
        id,
        workspaceId,
      );
    const updated = this.db.prepare("SELECT * FROM workspace_issues WHERE id = ?").get(id) as Row;
    return toIssue(updated);
  }

  deleteIssue(workspaceId: string, id: string): boolean {
    const result = this.db.prepare("DELETE FROM workspace_issues WHERE id = ? AND workspace_id = ?").run(id, workspaceId);
    return Number(result.changes) > 0;
  }

  listDevices(workspaceId: string): DeviceRow[] {
    const rows = this.db
      .prepare("SELECT * FROM devices WHERE workspace_id = ? ORDER BY last_seen_at DESC, rowid DESC LIMIT 200")
      .all(workspaceId) as Row[];
    return rows.map(toDevice);
  }

  registerDevice(input: {
    id: string;
    workspaceId: string;
    userId: string;
    hostname: string;
    platform: string;
    repo?: string | null;
    branch?: string | null;
    modelsJson?: string;
    lastSeenAt: string;
  }): DeviceRow {
    this.db
      .prepare(
        `INSERT INTO devices (id, workspace_id, user_id, hostname, platform, repo, branch, models_json, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           hostname = excluded.hostname, platform = excluded.platform, repo = excluded.repo,
           branch = excluded.branch, models_json = excluded.models_json, last_seen_at = excluded.last_seen_at`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.userId,
        input.hostname,
        input.platform,
        input.repo ?? null,
        input.branch ?? null,
        input.modelsJson ?? "[]",
        input.lastSeenAt,
      );
    const row = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(input.id) as Row;
    return toDevice(row);
  }

  deviceById(id: string): DeviceRow | undefined {
    const row = this.db.prepare("SELECT * FROM devices WHERE id = ?").get(id) as Row | undefined;
    return row ? toDevice(row) : undefined;
  }

  heartbeatDevice(id: string, at: string): DeviceRow | undefined {
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(at, id);
    return this.deviceById(id);
  }

  // ── bidirectional device task queue ──────────────────────────────────────
  createDeviceTask(input: {
    id: string;
    workspaceId: string;
    deviceId: string;
    action: DeviceTaskAction;
    argsJson: string;
    createdBy: string | null;
    createdAt: string;
  }): DeviceTaskRow {
    this.db
      .prepare(
        `INSERT INTO device_tasks (id, workspace_id, device_id, action, args_json, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.deviceId,
        input.action,
        input.argsJson,
        input.createdBy,
        input.createdAt,
      );
    return this.deviceTaskById(input.id) as DeviceTaskRow;
  }

  deviceTaskById(id: string): DeviceTaskRow | undefined {
    const row = this.db.prepare("SELECT * FROM device_tasks WHERE id = ?").get(id) as Row | undefined;
    return row ? toDeviceTask(row) : undefined;
  }

  listDeviceTasks(workspaceId: string, deviceId: string, limit = 50): DeviceTaskRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM device_tasks WHERE workspace_id = ? AND device_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(workspaceId, deviceId, Math.min(Math.max(limit, 1), 100)) as Row[];
    return rows.map(toDeviceTask);
  }

  /**
   * Atomically move one pending task to `running`. The guarded UPDATE is the
   * claim: a second poller can never receive the same task.
   */
  claimNextDeviceTask(deviceId: string, at: string): DeviceTaskRow | undefined {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM device_tasks WHERE device_id = ? AND status = 'pending'
           ORDER BY created_at ASC, rowid ASC LIMIT 1`,
        )
        .get(deviceId) as Row | undefined;
      if (!row) return undefined;
      const claimed = this.db
        .prepare("UPDATE device_tasks SET status = 'running', started_at = ? WHERE id = ? AND status = 'pending'")
        .run(at, str(row.id));
      if (Number(claimed.changes) === 0) return undefined;
      return this.deviceTaskById(str(row.id));
    });
  }

  /** Only a task already claimed for this device can be finished. */
  completeDeviceTask(input: {
    id: string;
    deviceId: string;
    status: Extract<DeviceTaskStatus, "completed" | "refused">;
    completedAt: string;
    output: string | null;
    reason: string | null;
    verdict: DeviceTaskVerdict;
    signedTraceJson: string;
    signerPublicKeyPem: string;
    signerFingerprint: string;
  }): DeviceTaskRow | undefined {
    const result = this.db
      .prepare(
        `UPDATE device_tasks SET status = ?, completed_at = ?, output = ?, reason = ?, verdict = ?,
           signed_trace_json = ?, signer_public_key_pem = ?, signer_fingerprint = ?
         WHERE id = ? AND device_id = ? AND status = 'running'`,
      )
      .run(
        input.status,
        input.completedAt,
        input.output,
        input.reason,
        input.verdict,
        input.signedTraceJson,
        input.signerPublicKeyPem,
        input.signerFingerprint,
        input.id,
        input.deviceId,
      );
    if (Number(result.changes) === 0) return undefined;
    return this.deviceTaskById(input.id);
  }

  /** One read for the Settings usage view: every count is a real SQLite count. */
  activityStats(workspaceId: string, userId: string): Record<string, unknown> {
    const count = (sql: string, ...params: Array<string | number>): number => {
      const row = this.db.prepare(sql).get(...params) as Row | undefined;
      return num(row?.total);
    };
    const issueRows = this.db
      .prepare("SELECT status, COUNT(*) AS total FROM workspace_issues WHERE workspace_id = ? GROUP BY status")
      .all(workspaceId) as Row[];
    const issuesByStatus: Record<string, number> = {
      todo: 0,
      in_progress: 0,
      in_review: 0,
      done: 0,
      cancelled: 0,
    };
    for (const row of issueRows) issuesByStatus[str(row.status)] = num(row.total);
    const providers = this.db
      .prepare("SELECT provider FROM oauth_tokens WHERE user_id = ?")
      .all(userId) as Row[];
    const identities = this.db
      .prepare("SELECT provider FROM oauth_identities WHERE user_id = ?")
      .all(userId) as Row[];
    const connected = new Set<string>();
    for (const row of providers) connected.add(str(row.provider));
    for (const row of identities) connected.add(str(row.provider));
    return {
      threads: count("SELECT COUNT(*) AS total FROM agent_threads WHERE workspace_id = ?", workspaceId),
      messages: count("SELECT COUNT(*) AS total FROM agent_messages WHERE workspace_id = ?", workspaceId),
      memories: count("SELECT COUNT(*) AS total FROM agent_memories WHERE workspace_id = ?", workspaceId),
      runs: count("SELECT COUNT(*) AS total FROM agent_runs WHERE workspace_id = ?", workspaceId),
      traces: count("SELECT COUNT(*) AS total FROM traces WHERE workspace_id = ?", workspaceId),
      scans: count("SELECT COUNT(*) AS total FROM scans WHERE workspace_id = ?", workspaceId),
      issuesByStatus,
      devices: count("SELECT COUNT(*) AS total FROM devices WHERE workspace_id = ?", workspaceId),
      tokens: count("SELECT COUNT(*) AS total FROM api_tokens WHERE workspace_id = ? AND revoked_at IS NULL", workspaceId),
      connectedProviders: [...connected],
      skills: count("SELECT COUNT(*) AS total FROM workspace_skills WHERE workspace_id = ?", workspaceId),
      policies: count("SELECT COUNT(*) AS total FROM policies WHERE workspace_id = ?", workspaceId),
      approvals: count("SELECT COUNT(*) AS total FROM approvals WHERE workspace_id = ?", workspaceId),
    };
  }

  // ── mobile pairing & device management ──────────────────────────────────
  createPairingCode(input: {
    id: string;
    codeHash: string;
    userId: string;
    deviceName: string;
    platform?: string | null;
    createdAt: string;
    expiresAt: string;
  }): PairingCodeRow {
    this.db
      .prepare(
        `INSERT INTO pairing_codes (id, code_hash, user_id, device_name, platform, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.codeHash,
        input.userId,
        input.deviceName,
        input.platform ?? null,
        input.createdAt,
        input.expiresAt,
      );
    return this.pairingCodeById(input.id) as PairingCodeRow;
  }

  pairingCodeById(id: string): PairingCodeRow | undefined {
    const row = this.db.prepare("SELECT * FROM pairing_codes WHERE id = ?").get(id) as Row | undefined;
    return row ? toPairingCode(row) : undefined;
  }

  /**
   * Atomically spend a pairing code. Returns false when the code was already
   * redeemed (or does not exist), so two racing redeems cannot both win.
   */
  redeemPairingCode(input: { id: string; redeemedAt: string; sessionId: string }): boolean {
    const result = this.db
      .prepare(
        `UPDATE pairing_codes SET redeemed_at = ?, redeemed_session_id = ?
         WHERE id = ? AND redeemed_at IS NULL`,
      )
      .run(input.redeemedAt, input.sessionId, input.id);
    return Number(result.changes) > 0;
  }

  /** Record a wrong-secret attempt; returns the new total so the caller can lock the code. */
  recordPairingFailure(id: string): number {
    this.db.prepare("UPDATE pairing_codes SET failed_attempts = failed_attempts + 1 WHERE id = ?").run(id);
    const row = this.db.prepare("SELECT failed_attempts FROM pairing_codes WHERE id = ?").get(id) as
      | Row
      | undefined;
    return num(row?.failed_attempts);
  }

  createPairedDevice(input: {
    id: string;
    userId: string;
    name: string;
    platform?: string | null;
    sessionId: string;
    pushToken?: string | null;
    createdAt: string;
    lastSeenAt: string;
  }): PairedDeviceRow {
    this.db
      .prepare(
        `INSERT INTO paired_devices (id, user_id, name, platform, session_id, push_token, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.userId,
        input.name,
        input.platform ?? null,
        input.sessionId,
        input.pushToken ?? null,
        input.createdAt,
        input.lastSeenAt,
      );
    return this.pairedDeviceById(input.id) as PairedDeviceRow;
  }

  pairedDeviceById(id: string): PairedDeviceRow | undefined {
    const row = this.db.prepare("SELECT * FROM paired_devices WHERE id = ?").get(id) as Row | undefined;
    return row ? toPairedDevice(row) : undefined;
  }

  pairedDeviceBySessionId(sessionId: string): PairedDeviceRow | undefined {
    const row = this.db.prepare("SELECT * FROM paired_devices WHERE session_id = ?").get(sessionId) as
      | Row
      | undefined;
    return row ? toPairedDevice(row) : undefined;
  }

  /** Live devices for one user, newest first. Revoked rows stay for the audit trail. */
  listPairedDevices(userId: string): PairedDeviceRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM paired_devices WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(userId) as Row[];
    return rows.map(toPairedDevice);
  }

  renamePairedDevice(input: { id: string; userId: string; name: string; at: string }): PairedDeviceRow | undefined {
    const result = this.db
      .prepare("UPDATE paired_devices SET name = ?, last_seen_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .run(input.name, input.at, input.id, input.userId);
    if (Number(result.changes) === 0) return undefined;
    return this.pairedDeviceById(input.id);
  }

  revokePairedDevice(input: { id: string; userId: string; at: string }): PairedDeviceRow | undefined {
    const result = this.db
      .prepare(
        "UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      )
      .run(input.at, input.id, input.userId);
    if (Number(result.changes) === 0) return undefined;
    return this.pairedDeviceById(input.id);
  }

  /** Drop a push token once the device is revoked and the sender has been told. */
  clearPairedDevicePushToken(id: string): void {
    this.db.prepare("UPDATE paired_devices SET push_token = NULL WHERE id = ?").run(id);
  }

  // ── persisted rate limits ─────────────────────────────────────────────────
  /** Persisted attempts for one namespaced bucket that are still inside its window. */
  loadRateLimitHits(bucketKey: string, sinceMs: number): number[] {
    const rows = this.db
      .prepare(
        "SELECT hit_at_ms FROM rate_limit_hits WHERE bucket_key = ? AND hit_at_ms >= ? ORDER BY hit_at_ms ASC",
      )
      .all(bucketKey, sinceMs) as Row[];
    return rows.map((row) => num(row.hit_at_ms));
  }

  recordRateLimitHit(bucketKey: string, hitAtMs: number, expiresAtMs: number): void {
    this.db
      .prepare("INSERT INTO rate_limit_hits (bucket_key, hit_at_ms, expires_at_ms) VALUES (?, ?, ?)")
      .run(bucketKey, Math.trunc(hitAtMs), Math.trunc(expiresAtMs));
  }

  /** Batched prune of closed windows; returns the rows removed by this call. */
  pruneRateLimitHits(nowMs: number, limit: number): number {
    const result = this.db
      .prepare(
        `DELETE FROM rate_limit_hits WHERE rowid IN (
           SELECT rowid FROM rate_limit_hits WHERE expires_at_ms <= ? LIMIT ?
         )`,
      )
      .run(Math.trunc(nowMs), Math.trunc(limit));
    return Number(result.changes);
  }

  // ── persisted login lockout ───────────────────────────────────────────────
  loadLoginLockout(bucketKey: string): {
    failureCount: number;
    windowStartedAtMs: number;
    lockedUntilMs: number;
  } | null {
    const row = this.db
      .prepare(
        "SELECT failure_count, window_started_at_ms, locked_until_ms FROM login_lockouts WHERE bucket_key = ?",
      )
      .get(bucketKey) as Row | undefined;
    if (!row) return null;
    return {
      failureCount: num(row.failure_count),
      windowStartedAtMs: num(row.window_started_at_ms),
      lockedUntilMs: num(row.locked_until_ms),
    };
  }

  saveLoginLockout(
    bucketKey: string,
    state: { failureCount: number; windowStartedAtMs: number; lockedUntilMs: number },
    updatedAt: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO login_lockouts
           (bucket_key, failure_count, window_started_at_ms, locked_until_ms, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET
           failure_count = excluded.failure_count,
           window_started_at_ms = excluded.window_started_at_ms,
           locked_until_ms = excluded.locked_until_ms,
           updated_at = excluded.updated_at`,
      )
      .run(
        bucketKey,
        Math.trunc(state.failureCount),
        Math.trunc(state.windowStartedAtMs),
        Math.trunc(state.lockedUntilMs),
        updatedAt,
      );
  }

  clearLoginLockout(bucketKey: string): void {
    this.db.prepare("DELETE FROM login_lockouts WHERE bucket_key = ?").run(bucketKey);
  }

  /** Batched prune of lockout rows whose lockout has elapsed. */
  pruneLoginLockouts(nowMs: number, limit: number): number {
    const result = this.db
      .prepare(
        `DELETE FROM login_lockouts WHERE rowid IN (
           SELECT rowid FROM login_lockouts WHERE locked_until_ms <= ? LIMIT ?
         )`,
      )
      .run(Math.trunc(nowMs), Math.trunc(limit));
    return Number(result.changes);
  }

  // ── automatic retention: dead ephemeral and terminal rows ─────────────────
  /**
   * Batched delete against one constant predicate. Only called from the
   * methods below, whose table and predicate are literals in this file: no
   * caller-supplied table name or SQL fragment ever reaches this statement.
   */
  private purgeOlderThan(table: string, predicate: string, cutoffIso: string, limit: number): number {
    const result = this.db
      .prepare(
        `DELETE FROM ${table} WHERE rowid IN (
           SELECT rowid FROM ${table} WHERE ${predicate} LIMIT ?
         )`,
      )
      .run(cutoffIso, Math.trunc(limit));
    return Number(result.changes);
  }

  /** Sessions whose own expiry has passed. A live session is never selected. */
  purgeExpiredSessions(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("sessions", "expires_at <= ?", cutoffIso, limit);
  }

  /** Invites that expired without ever being accepted. Accepted rows stay. */
  purgeDeadWorkspaceInvites(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan(
      "workspace_invites",
      "accepted_at IS NULL AND expires_at <= ?",
      cutoffIso,
      limit,
    );
  }

  /** Share tokens whose expiry has passed. A share with no expiry stays. */
  purgeExpiredRunShares(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("run_shares", "expires_at IS NOT NULL AND expires_at <= ?", cutoffIso, limit);
  }

  /** Single-use OAuth states past their expiry (consumed or abandoned). */
  purgeExpiredOauthStates(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("oauth_states", "expires_at <= ?", cutoffIso, limit);
  }

  /** Pending MFA challenges past their expiry. */
  purgeExpiredMfaChallenges(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("mfa_challenges", "expires_at <= ?", cutoffIso, limit);
  }

  /** WebAuthn registration/assertion challenges past their expiry. */
  purgeExpiredWebAuthnChallenges(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("webauthn_challenges", "expires_at <= ?", cutoffIso, limit);
  }

  /** Pairing codes past their expiry; an unexpired code is never deleted. */
  purgeExpiredPairingCodes(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("pairing_codes", "expires_at <= ?", cutoffIso, limit);
  }

  /** Presence rows whose heartbeat expired. */
  purgeExpiredSharedProjectPresence(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("shared_project_presence", "expires_at <= ?", cutoffIso, limit);
  }

  /** Idempotency keys whose replay window closed. */
  purgeExpiredIdempotencyKeys(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("idempotency_keys", "expires_at <= ?", cutoffIso, limit);
  }

  /** Timers that already fired or were cancelled. A pending timer stays. */
  purgeTerminalAutomationTimers(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan(
      "automation_timers",
      "status IN ('fired','cancelled') AND fire_at <= ?",
      cutoffIso,
      limit,
    );
  }

  /** Provider event dedupe rows past the retention window. */
  purgeAutomationEventDeliveries(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("automation_event_deliveries", "received_at <= ?", cutoffIso, limit);
  }

  /** Terminal contact submissions. A pending row is never deleted. */
  purgeTerminalContactSubmissions(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan(
      "contact_submissions",
      "status IN ('sent','failed','skipped','spam') AND created_at <= ?",
      cutoffIso,
      limit,
    );
  }

  /** Billing webhook dedupe rows past their long retention window. */
  purgeBillingWebhookEvents(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("billing_webhook_events", "received_at <= ?", cutoffIso, limit);
  }

  /**
   * Workspace event replay rows past the event window. Events that an enabled
   * SIEM sink has not exported yet (their `seq` is past the workspace
   * checkpoint) are never selected, so an outage longer than the event window
   * cannot delete the backlog before it is delivered.
   */
  purgeEvents(cutoffIso: string, limit: number): number {
    const result = this.db
      .prepare(
        `DELETE FROM events WHERE rowid IN (
           SELECT e.rowid FROM events e
           WHERE e.created_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM siem_configs c
               LEFT JOIN siem_checkpoints k ON k.workspace_id = c.workspace_id
               WHERE c.workspace_id = e.workspace_id
                 AND c.enabled = 1
                 AND e.seq > COALESCE(k.last_seq, 0)
             )
           ORDER BY e.created_at ASC LIMIT ?
         )`,
      )
      .run(cutoffIso, Math.trunc(limit));
    return Number(result.changes);
  }

  /** Per-step cost ledger rows past the ledger window. */
  purgeCostLedger(cutoffIso: string, limit: number): number {
    return this.purgeOlderThan("avatar_cost_ledger", "created_at <= ?", cutoffIso, limit);
  }

  // ── automatic retention ───────────────────────────────────────────────────
  /**
   * Delete one batch of expired approvals whose own TTL ended at or before
   * `cutoffIso`. Pending, approved and refused rows are never selected: this
   * only removes records that already reached a terminal expired state, and
   * the status predicate is re-checked on the DELETE itself.
   */
  purgeExpiredApprovals(cutoffIso: string, limit: number): string[] {
    {
      const rows = this.db
        .prepare(
          `SELECT id FROM approvals
           WHERE status IN ('expired','expired_unowned') AND expires_at <= ?
           ORDER BY expires_at ASC LIMIT ?`,
        )
        .all(cutoffIso, Math.trunc(limit)) as Row[];
      if (rows.length === 0) return [];
      const statement = this.db.prepare(
        `DELETE FROM approvals
         WHERE id = ? AND status IN ('expired','expired_unowned') AND expires_at <= ?`,
      );
      const deleted: string[] = [];
      for (const row of rows) {
        if (Number(statement.run(str(row.id), cutoffIso).changes) > 0) deleted.push(str(row.id));
      }
      return deleted;
    }
  }

  /** Register a generated audit export, rotating the workspace's previous current artifact. */
  recordAuditExportArtifact(input: {
    id: string;
    workspaceId: string;
    format: "json" | "ndjson";
    bodyDigest: string;
    generatedAt: string;
    payload: string | null;
  }): void {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE audit_export_artifacts SET rotated_at = ? WHERE workspace_id = ? AND rotated_at IS NULL",
        )
        .run(input.generatedAt, input.workspaceId);
      this.db
        .prepare(
          `INSERT INTO audit_export_artifacts
             (id, workspace_id, format, body_digest, generated_at, rotated_at, payload)
           VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(input.id, input.workspaceId, input.format, input.bodyDigest, input.generatedAt, input.payload);
    });
  }

  listAuditExportArtifacts(workspaceId: string): Array<{
    id: string;
    format: "json" | "ndjson";
    bodyDigest: string;
    generatedAt: string;
    rotatedAt: string | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, format, body_digest, generated_at, rotated_at
         FROM audit_export_artifacts WHERE workspace_id = ?
         ORDER BY generated_at ASC`,
      )
      .all(workspaceId) as Row[];
    return rows.map((row) => ({
      id: str(row.id),
      format: str(row.format) as "json" | "ndjson",
      bodyDigest: str(row.body_digest),
      generatedAt: str(row.generated_at),
      rotatedAt: nullableStr(row.rotated_at),
    }));
  }

  /** Batched delete of rotated artifacts older than the retention window. */
  purgeRotatedAuditExports(cutoffIso: string, limit: number): number {
    const result = this.db
      .prepare(
        `DELETE FROM audit_export_artifacts WHERE id IN (
           SELECT id FROM audit_export_artifacts
           WHERE rotated_at IS NOT NULL AND generated_at <= ? LIMIT ?
         )`,
      )
      .run(cutoffIso, Math.trunc(limit));
    return Number(result.changes);
  }

  /** Record one retention batch that deleted rows, so the sweep is auditable afterwards. */
  journalRetention(input: { table: string; cutoffIso: string; deleted: number; ranAt: string }): void {
    this.db
      .prepare("INSERT INTO retention_journal (table_name, cutoff_iso, deleted, ran_at) VALUES (?, ?, ?, ?)")
      .run(input.table, input.cutoffIso, Math.trunc(input.deleted), input.ranAt);
  }

  listRetentionJournal(limit = 50): Array<{
    id: number;
    table: string;
    cutoffIso: string;
    deleted: number;
    ranAt: string;
  }> {
    const rows = this.db
      .prepare(
        "SELECT id, table_name, cutoff_iso, deleted, ran_at FROM retention_journal ORDER BY id DESC LIMIT ?",
      )
      .all(Math.trunc(limit)) as Row[];
    return rows.map((row) => ({
      id: num(row.id),
      table: str(row.table_name),
      cutoffIso: str(row.cutoff_iso),
      deleted: num(row.deleted),
      ranAt: str(row.ran_at),
    }));
  }

  // ── workspace signing key versions ───────────────────────────────────────
  listWorkspaceKeyVersions(workspaceId: string): WorkspaceKeyVersionRow[] {
    const rows = this.db
      .prepare("SELECT * FROM workspace_key_versions WHERE workspace_id = ? ORDER BY version ASC")
      .all(workspaceId) as Row[];
    return rows.map(toKeyVersion);
  }

  workspaceKeyVersionById(id: string): WorkspaceKeyVersionRow | undefined {
    const row = this.db.prepare("SELECT * FROM workspace_key_versions WHERE id = ?").get(id) as Row | undefined;
    return row ? toKeyVersion(row) : undefined;
  }

  workspaceKeyVersionByFingerprint(workspaceId: string, fingerprint: string): WorkspaceKeyVersionRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM workspace_key_versions WHERE workspace_id = ? AND key_fingerprint = ?")
      .get(workspaceId, fingerprint) as Row | undefined;
    return row ? toKeyVersion(row) : undefined;
  }

  nextWorkspaceKeyVersion(workspaceId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(version), 0) AS max_version FROM workspace_key_versions WHERE workspace_id = ?")
      .get(workspaceId) as Row | undefined;
    return num(row?.max_version) + 1;
  }

  insertWorkspaceKeyVersion(input: {
    id: string;
    workspaceId: string;
    version: number;
    publicKeyPem: string;
    privateKeyCiphertext: string;
    keyFingerprint: string;
    algorithm: string;
    custody: string;
    status: "active" | "retired" | "revoked";
    createdAt: string;
  }): WorkspaceKeyVersionRow {
    this.db
      .prepare(
        `INSERT INTO workspace_key_versions
           (id, workspace_id, version, public_key_pem, private_key_ciphertext, key_fingerprint, algorithm, custody, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.version,
        input.publicKeyPem,
        input.privateKeyCiphertext,
        input.keyFingerprint,
        input.algorithm,
        input.custody,
        input.status,
        input.createdAt,
      );
    return this.workspaceKeyVersionById(input.id) as WorkspaceKeyVersionRow;
  }

  retireWorkspaceKeyVersion(workspaceId: string, id: string, at: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE workspace_key_versions SET status = 'retired', retired_at = ? WHERE workspace_id = ? AND id = ? AND status = 'active'",
      )
      .run(at, workspaceId, id);
    return Number(result.changes) > 0;
  }

  revokeWorkspaceKeyVersion(workspaceId: string, id: string, at: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE workspace_key_versions SET status = 'revoked', revoked_at = ? WHERE workspace_id = ? AND id = ? AND status = 'retired'",
      )
      .run(at, workspaceId, id);
    return Number(result.changes) > 0;
  }

  /**
   * Re-encrypt every secret sealed under the master key with `rewrap` in one
   * transaction: workspace signing keys (active pointer and version history),
   * the SIEM sink HMAC secret, TOTP secrets, OAuth tokens, automation webhook
   * signing secrets and sealed MCP environment values. Any ciphertext that
   * does not decrypt under the old key throws and rolls the whole rewrap back,
   * so the database is never left half-rotated.
   */
  rewrapSealedSecrets(rewrap: (ciphertext: string) => string): RewrapSealedSecretsResult {
    return this.transaction(() => {
      // One old ciphertext maps to one new ciphertext, so the active pointer
      // and its version row stay byte-identical after the rewrap.
      const memo = new Map<string, string>();
      const rewrapOnce = (ciphertext: string): string => {
        const cached = memo.get(ciphertext);
        if (cached !== undefined) return cached;
        const next = rewrap(ciphertext);
        memo.set(ciphertext, next);
        return next;
      };
      const byTable: Record<string, number> = {};
      const count = (table: string, rows: number): void => {
        if (rows > 0) byTable[table] = rows;
      };

      let updated = 0;
      const versions = this.db
        .prepare("SELECT id, private_key_ciphertext FROM workspace_key_versions")
        .all() as Row[];
      const updateVersion = this.db.prepare(
        "UPDATE workspace_key_versions SET private_key_ciphertext = ? WHERE id = ?",
      );
      for (const row of versions) {
        const next = rewrapOnce(str(row.private_key_ciphertext));
        if (next !== str(row.private_key_ciphertext)) {
          updateVersion.run(next, str(row.id));
          updated += 1;
        }
      }
      count("workspace_key_versions", updated);

      updated = 0;
      const keys = this.db.prepare("SELECT workspace_id, private_key_ciphertext FROM workspace_keys").all() as Row[];
      const updateKey = this.db.prepare(
        "UPDATE workspace_keys SET private_key_ciphertext = ? WHERE workspace_id = ?",
      );
      for (const row of keys) {
        const next = rewrapOnce(str(row.private_key_ciphertext));
        if (next !== str(row.private_key_ciphertext)) {
          updateKey.run(next, str(row.workspace_id));
          updated += 1;
        }
      }
      count("workspace_keys", updated);

      updated = 0;
      const siemConfigs = this.db
        .prepare("SELECT workspace_id, secret_ciphertext FROM siem_configs WHERE secret_ciphertext IS NOT NULL")
        .all() as Row[];
      const updateSiem = this.db.prepare("UPDATE siem_configs SET secret_ciphertext = ? WHERE workspace_id = ?");
      for (const row of siemConfigs) {
        const current = str(row.secret_ciphertext);
        const next = rewrapOnce(current);
        if (next !== current) {
          updateSiem.run(next, str(row.workspace_id));
          updated += 1;
        }
      }
      count("siem_configs", updated);

      updated = 0;
      const mfaRows = this.db.prepare("SELECT user_id, secret_encrypted FROM user_mfa").all() as Row[];
      const updateMfa = this.db.prepare("UPDATE user_mfa SET secret_encrypted = ? WHERE user_id = ?");
      for (const row of mfaRows) {
        const current = str(row.secret_encrypted);
        const next = rewrapOnce(current);
        if (next !== current) {
          updateMfa.run(next, str(row.user_id));
          updated += 1;
        }
      }
      count("user_mfa", updated);

      updated = 0;
      const oauthRows = this.db
        .prepare("SELECT user_id, provider, token_ciphertext FROM oauth_tokens")
        .all() as Row[];
      const updateOauth = this.db.prepare(
        "UPDATE oauth_tokens SET token_ciphertext = ? WHERE user_id = ? AND provider = ?",
      );
      for (const row of oauthRows) {
        const current = str(row.token_ciphertext);
        const next = rewrapOnce(current);
        if (next !== current) {
          updateOauth.run(next, str(row.user_id), str(row.provider));
          updated += 1;
        }
      }
      count("oauth_tokens", updated);

      updated = 0;
      const triggerRows = this.db
        .prepare("SELECT id, signing_secret_ciphertext FROM automation_event_triggers")
        .all() as Row[];
      const updateTrigger = this.db.prepare(
        "UPDATE automation_event_triggers SET signing_secret_ciphertext = ? WHERE id = ?",
      );
      for (const row of triggerRows) {
        const current = str(row.signing_secret_ciphertext);
        const next = rewrapOnce(current);
        if (next !== current) {
          updateTrigger.run(next, str(row.id));
          updated += 1;
        }
      }
      count("automation_event_triggers", updated);

      updated = 0;
      const mcpRows = this.db
        .prepare("SELECT id, env_sealed FROM mcp_servers WHERE env_sealed IS NOT NULL")
        .all() as Row[];
      const updateMcp = this.db.prepare("UPDATE mcp_servers SET env_sealed = ? WHERE id = ?");
      for (const row of mcpRows) {
        const raw = str(row.env_sealed);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error(`mcp_servers.env_sealed for ${str(row.id)} is not valid JSON; refusing to rotate`);
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error(`mcp_servers.env_sealed for ${str(row.id)} is not a JSON object; refusing to rotate`);
        }
        let changed = false;
        const nextSealed: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value !== "string") {
            throw new Error(`mcp_servers.env_sealed for ${str(row.id)} has a non-string value; refusing to rotate`);
          }
          const next = rewrapOnce(value);
          if (next !== value) changed = true;
          nextSealed[key] = next;
        }
        if (changed) {
          updateMcp.run(JSON.stringify(nextSealed), str(row.id));
          updated += 1;
        }
      }
      count("mcp_servers", updated);

      const total = Object.values(byTable).reduce((sum, value) => sum + value, 0);
      return { total, byTable };
    });
  }

  // ── SIEM export ──────────────────────────────────────────────────────────
  siemConfig(workspaceId: string): SiemConfigRow | undefined {
    const row = this.db.prepare("SELECT * FROM siem_configs WHERE workspace_id = ?").get(workspaceId) as
      | Row
      | undefined;
    return row ? toSiemConfig(row) : undefined;
  }

  upsertSiemConfig(input: SiemConfigRow): SiemConfigRow {
    this.db
      .prepare(
        `INSERT INTO siem_configs
           (workspace_id, enabled, sink_type, format, url, host, port, transport, secret_ciphertext, batch_size, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           enabled = excluded.enabled,
           sink_type = excluded.sink_type,
           format = excluded.format,
           url = excluded.url,
           host = excluded.host,
           port = excluded.port,
           transport = excluded.transport,
           secret_ciphertext = excluded.secret_ciphertext,
           batch_size = excluded.batch_size,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.workspaceId,
        input.enabled ? 1 : 0,
        input.sinkType,
        input.format,
        input.url,
        input.host,
        input.port,
        input.transport,
        input.secretCiphertext,
        input.batchSize,
        input.updatedBy,
        input.updatedAt,
      );
    return this.siemConfig(input.workspaceId) as SiemConfigRow;
  }

  deleteSiemConfig(workspaceId: string): boolean {
    const result = this.db.prepare("DELETE FROM siem_configs WHERE workspace_id = ?").run(workspaceId);
    return Number(result.changes) > 0;
  }

  listEnabledSiemConfigs(): SiemConfigRow[] {
    const rows = this.db.prepare("SELECT * FROM siem_configs WHERE enabled = 1 ORDER BY workspace_id ASC").all() as Row[];
    return rows.map(toSiemConfig);
  }

  siemCheckpoint(workspaceId: string): SiemCheckpointRow {
    const row = this.db.prepare("SELECT * FROM siem_checkpoints WHERE workspace_id = ?").get(workspaceId) as
      | Row
      | undefined;
    if (!row) {
      return {
        workspaceId,
        lastSeq: 0,
        lastSequence: 0,
        lastEventId: null,
        lastDigest: null,
        consecutiveFailures: 0,
        lastError: null,
        lastDeliveryAt: null,
        updatedAt: "",
      };
    }
    return toSiemCheckpoint(row);
  }

  saveSiemCheckpoint(input: SiemCheckpointRow): void {
    // The export position only ever moves forward: a stale writer can never
    // rewind `last_seq`/`last_sequence` or the chain head it points at.
    this.db
      .prepare(
        `INSERT INTO siem_checkpoints
           (workspace_id, last_seq, last_sequence, last_event_id, last_digest, consecutive_failures, last_error, last_delivery_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           last_seq = CASE WHEN excluded.last_seq >= siem_checkpoints.last_seq
                           THEN excluded.last_seq ELSE siem_checkpoints.last_seq END,
           last_sequence = CASE WHEN excluded.last_seq >= siem_checkpoints.last_seq
                                THEN excluded.last_sequence ELSE siem_checkpoints.last_sequence END,
           last_event_id = CASE WHEN excluded.last_seq >= siem_checkpoints.last_seq
                                THEN excluded.last_event_id ELSE siem_checkpoints.last_event_id END,
           last_digest = CASE WHEN excluded.last_seq >= siem_checkpoints.last_seq
                              THEN excluded.last_digest ELSE siem_checkpoints.last_digest END,
           last_delivery_at = CASE WHEN excluded.last_seq >= siem_checkpoints.last_seq
                                   THEN excluded.last_delivery_at ELSE siem_checkpoints.last_delivery_at END,
           consecutive_failures = CASE WHEN excluded.last_seq >= siem_checkpoints.last_seq
                                       THEN excluded.consecutive_failures ELSE siem_checkpoints.consecutive_failures END,
           last_error = CASE WHEN excluded.last_seq >= siem_checkpoints.last_seq
                             THEN excluded.last_error ELSE siem_checkpoints.last_error END,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.workspaceId,
        Math.trunc(input.lastSeq),
        Math.trunc(input.lastSequence),
        input.lastEventId,
        input.lastDigest,
        Math.trunc(input.consecutiveFailures),
        input.lastError,
        input.lastDeliveryAt,
        input.updatedAt,
      );
  }

  recordSiemFailure(workspaceId: string, error: string, at: string): number {
    const current = this.siemCheckpoint(workspaceId);
    const failures = current.consecutiveFailures + 1;
    this.saveSiemCheckpoint({ ...current, consecutiveFailures: failures, lastError: error.slice(0, 500), updatedAt: at });
    return failures;
  }

  listEventsAfterSeq(workspaceId: string, afterSeq: number, limit: number): EventRow[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
      .all(workspaceId, Math.trunc(afterSeq), Math.trunc(limit)) as Row[];
    return rows.map((row) => ({
      id: str(row.id),
      workspaceId: str(row.workspace_id),
      type: str(row.type),
      payloadJson: str(row.payload_json),
      createdAt: str(row.created_at),
      seq: num(row.seq),
    }));
  }

  countEventsAfterSeq(workspaceId: string, afterSeq: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS total FROM events WHERE workspace_id = ? AND seq > ?")
      .get(workspaceId, Math.trunc(afterSeq)) as Row | undefined;
    return num(row?.total);
  }

  insertSiemDeadLetter(input: {
    id: string;
    workspaceId: string;
    sinkType: string;
    format: string;
    eventIds: string[];
    payloadJson: string;
    error: string;
    attempts: number;
    createdAt: string;
  }): SiemDeadLetterRow {
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO siem_dead_letters
             (id, workspace_id, sink_type, format, event_ids_json, payload_json, error, attempts, created_at, replayed_at, replay_count)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)`,
        )
        .run(
          input.id,
          input.workspaceId,
          input.sinkType,
          input.format,
          JSON.stringify(input.eventIds),
          input.payloadJson,
          input.error.slice(0, 500),
          Math.trunc(input.attempts),
          input.createdAt,
        );
      // Bound the queue per workspace: drop the oldest rows beyond the cap so
      // a sink that permanently refuses batches cannot grow the table forever.
      this.db
        .prepare(
          `DELETE FROM siem_dead_letters
           WHERE workspace_id = ? AND id NOT IN (
             SELECT id FROM siem_dead_letters WHERE workspace_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           )`,
        )
        .run(input.workspaceId, input.workspaceId, SIEM_DEAD_LETTER_CAP);
      return this.siemDeadLetterById(input.id) as SiemDeadLetterRow;
    });
  }

  siemDeadLetterById(id: string): SiemDeadLetterRow | undefined {
    const row = this.db.prepare("SELECT * FROM siem_dead_letters WHERE id = ?").get(id) as Row | undefined;
    return row ? toSiemDeadLetter(row) : undefined;
  }

  listSiemDeadLetters(workspaceId: string, limit = 100): SiemDeadLetterRow[] {
    const rows = this.db
      .prepare("SELECT * FROM siem_dead_letters WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(Math.trunc(limit), 1), 500)) as Row[];
    return rows.map(toSiemDeadLetter);
  }

  markSiemDeadLetterReplayed(id: string, at: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE siem_dead_letters SET replayed_at = ?, replay_count = replay_count + 1 WHERE id = ?",
      )
      .run(at, id);
    return Number(result.changes) > 0;
  }

  // ── per-workspace retention policy, legal hold and deletion receipts ─────
  workspaceRetentionPolicy(workspaceId: string): WorkspaceRetentionPolicyRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM workspace_retention_policies WHERE workspace_id = ?")
      .get(workspaceId) as Row | undefined;
    return row ? toRetentionPolicy(row) : undefined;
  }

  upsertWorkspaceRetentionPolicy(input: WorkspaceRetentionPolicyRow): WorkspaceRetentionPolicyRow {
    this.db
      .prepare(
        `INSERT INTO workspace_retention_policies
           (workspace_id, trace_retention_days, evidence_retention_days, run_retention_days, scan_retention_days,
            desktop_retention_days, backup_retention_days, legal_hold, legal_hold_reason, legal_hold_set_by,
            legal_hold_set_at, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           trace_retention_days = excluded.trace_retention_days,
           evidence_retention_days = excluded.evidence_retention_days,
           run_retention_days = excluded.run_retention_days,
           scan_retention_days = excluded.scan_retention_days,
           desktop_retention_days = excluded.desktop_retention_days,
           backup_retention_days = excluded.backup_retention_days,
           legal_hold = excluded.legal_hold,
           legal_hold_reason = excluded.legal_hold_reason,
           legal_hold_set_by = excluded.legal_hold_set_by,
           legal_hold_set_at = excluded.legal_hold_set_at,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.workspaceId,
        Math.trunc(input.traceRetentionDays),
        Math.trunc(input.evidenceRetentionDays),
        Math.trunc(input.runRetentionDays),
        Math.trunc(input.scanRetentionDays),
        Math.trunc(input.desktopRetentionDays),
        Math.trunc(input.backupRetentionDays),
        input.legalHold ? 1 : 0,
        input.legalHoldReason,
        input.legalHoldSetBy,
        input.legalHoldSetAt,
        input.updatedBy,
        input.updatedAt,
      );
    return this.workspaceRetentionPolicy(input.workspaceId) as WorkspaceRetentionPolicyRow;
  }

  listWorkspacesWithRetentionPolicy(): WorkspaceRetentionPolicyRow[] {
    const rows = this.db
      .prepare("SELECT * FROM workspace_retention_policies ORDER BY workspace_id ASC")
      .all() as Row[];
    return rows.map(toRetentionPolicy);
  }

  insertDeletionReceipt(input: DeletionReceiptRow): DeletionReceiptRow {
    this.db
      .prepare(
        `INSERT INTO deletion_receipts
           (id, workspace_id, policy_json, cutoffs_json, deleted_json, total_deleted, digest, signature,
            signer_fingerprint, previous_digest, restore_expiry_at, purged_at, purged_by, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.policyJson,
        input.cutoffsJson,
        input.deletedJson,
        Math.trunc(input.totalDeleted),
        input.digest,
        input.signature,
        input.signerFingerprint,
        input.previousReceiptDigest,
        input.restoreExpiryAt,
        input.purgedAt,
        input.purgedBy,
        input.source,
        input.createdAt,
      );
    return this.deletionReceiptById(input.workspaceId, input.id) as DeletionReceiptRow;
  }

  deletionReceiptById(workspaceId: string, id: string): DeletionReceiptRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM deletion_receipts WHERE workspace_id = ? AND id = ?")
      .get(workspaceId, id) as Row | undefined;
    return row ? toDeletionReceipt(row) : undefined;
  }

  latestDeletionReceipt(workspaceId: string): DeletionReceiptRow | undefined {
    // Receipts are appended in purge order; rowid order survives a clock step
    // backwards, which `created_at` ordering would turn into a broken chain.
    const row = this.db
      .prepare("SELECT * FROM deletion_receipts WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(workspaceId) as Row | undefined;
    return row ? toDeletionReceipt(row) : undefined;
  }

  listDeletionReceipts(workspaceId: string, limit = 100): DeletionReceiptRow[] {
    const rows = this.db
      .prepare("SELECT * FROM deletion_receipts WHERE workspace_id = ? ORDER BY rowid DESC LIMIT ?")
      .all(workspaceId, Math.min(Math.max(Math.trunc(limit), 1), 500)) as Row[];
    return rows.map(toDeletionReceipt);
  }

  /** Every receipt for a workspace, oldest first, for chain verification. */
  listDeletionReceiptsAsc(workspaceId: string): DeletionReceiptRow[] {
    const rows = this.db
      .prepare("SELECT * FROM deletion_receipts WHERE workspace_id = ? ORDER BY rowid ASC")
      .all(workspaceId) as Row[];
    return rows.map(toDeletionReceipt);
  }

  /** Reclaim free pages after a purge. SQLite refuses VACUUM inside a transaction. */
  vacuum(): void {
    this.db.exec("VACUUM");
  }

  /** Truncate the WAL after a purge so deleted pages do not linger in the log. */
  checkpointWal(): { busy: number; log: number; checkpointed: number } {
    const row = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as Row | undefined;
    return { busy: num(row?.busy), log: num(row?.log), checkpointed: num(row?.checkpointed) };
  }

  countWorkspaceRowsOlderThan(table: WorkspacePurgeTable, workspaceId: string, cutoffIso: string): number {
    const safe = assertPurgeTable(table);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS total FROM ${safe} WHERE workspace_id = ? AND created_at <= ?`)
      .get(workspaceId, cutoffIso) as Row | undefined;
    return num(row?.total);
  }

  purgeWorkspaceRowsOlderThan(
    table: WorkspacePurgeTable,
    workspaceId: string,
    cutoffIso: string,
    limit: number,
  ): number {
    const safe = assertPurgeTable(table);
    const result = this.db
      .prepare(
        `DELETE FROM ${safe} WHERE rowid IN (
           SELECT rowid FROM ${safe} WHERE workspace_id = ? AND created_at <= ? ORDER BY created_at ASC LIMIT ?
         )`,
      )
      .run(workspaceId, cutoffIso, Math.trunc(limit));
    return Number(result.changes);
  }

  /**
   * Delete one batch of run records past the TTL together with the child rows
   * that would otherwise disappear silently through `ON DELETE CASCADE`
   * (`run_shares`, `run_comments`). Returns every table's count so the purge
   * receipt and journal record what was actually removed.
   */
  purgeWorkspaceRunRecords(
    workspaceId: string,
    cutoffIso: string,
    limit: number,
  ): { runRecords: number; runShares: number; runComments: number } {
    return this.transaction(() => {
      const ids = (
        this.db
          .prepare(
            `SELECT id FROM run_records WHERE workspace_id = ? AND created_at <= ?
             ORDER BY created_at ASC LIMIT ?`,
          )
          .all(workspaceId, cutoffIso, Math.trunc(limit)) as Row[]
      ).map((row) => str(row.id));
      if (ids.length === 0) return { runRecords: 0, runShares: 0, runComments: 0 };
      const placeholders = ids.map(() => "?").join(", ");
      const shares = this.db
        .prepare(`DELETE FROM run_shares WHERE run_id IN (${placeholders})`)
        .run(...ids);
      const comments = this.db
        .prepare(`DELETE FROM run_comments WHERE run_id IN (${placeholders})`)
        .run(...ids);
      const records = this.db
        .prepare(`DELETE FROM run_records WHERE id IN (${placeholders})`)
        .run(...ids);
      return {
        runRecords: Number(records.changes),
        runShares: Number(shares.changes),
        runComments: Number(comments.changes),
      };
    });
  }

}

export interface RewrapSealedSecretsResult {
  /** Total rows re-encrypted across every sealed-secret table. */
  total: number;
  /** Rows re-encrypted per table; tables with nothing to rewrap are omitted. */
  byTable: Record<string, number>;
}

const SIEM_DEAD_LETTER_CAP = 500;

export type WorkspacePurgeTable = "traces" | "evidence_bundles" | "run_records" | "scans" | "desktop_evidence";

const WORKSPACE_PURGE_TABLES: ReadonlySet<string> = new Set<WorkspacePurgeTable>([
  "traces",
  "evidence_bundles",
  "run_records",
  "scans",
  "desktop_evidence",
]);

/** Table names are interpolated into SQL, so only the allow-listed five pass. */
function assertPurgeTable(table: WorkspacePurgeTable): WorkspacePurgeTable {
  if (!WORKSPACE_PURGE_TABLES.has(table)) throw new Error(`unsupported purge table: ${String(table)}`);
  return table;
}

function toKeyVersion(row: Row): WorkspaceKeyVersionRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    version: num(row.version),
    publicKeyPem: str(row.public_key_pem),
    privateKeyCiphertext: str(row.private_key_ciphertext),
    keyFingerprint: str(row.key_fingerprint),
    algorithm: str(row.algorithm),
    custody: str(row.custody),
    status: str(row.status) as WorkspaceKeyVersionRow["status"],
    createdAt: str(row.created_at),
    retiredAt: nullableStr(row.retired_at),
    revokedAt: nullableStr(row.revoked_at),
  };
}

function toSiemConfig(row: Row): SiemConfigRow {
  return {
    workspaceId: str(row.workspace_id),
    enabled: num(row.enabled) === 1,
    sinkType: str(row.sink_type) as SiemConfigRow["sinkType"],
    format: str(row.format) as SiemConfigRow["format"],
    url: nullableStr(row.url),
    host: nullableStr(row.host),
    port: row.port === null || row.port === undefined ? null : num(row.port),
    transport: nullableStr(row.transport) as SiemConfigRow["transport"],
    secretCiphertext: nullableStr(row.secret_ciphertext),
    batchSize: num(row.batch_size),
    updatedBy: str(row.updated_by),
    updatedAt: str(row.updated_at),
  };
}

function toSiemCheckpoint(row: Row): SiemCheckpointRow {
  return {
    workspaceId: str(row.workspace_id),
    lastSeq: num(row.last_seq),
    lastSequence: num(row.last_sequence),
    lastEventId: nullableStr(row.last_event_id),
    lastDigest: nullableStr(row.last_digest),
    consecutiveFailures: num(row.consecutive_failures),
    lastError: nullableStr(row.last_error),
    lastDeliveryAt: nullableStr(row.last_delivery_at),
    updatedAt: str(row.updated_at),
  };
}

function toSiemDeadLetter(row: Row): SiemDeadLetterRow {
  let eventIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(str(row.event_ids_json));
    if (Array.isArray(parsed)) eventIds = parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    eventIds = [];
  }
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    sinkType: str(row.sink_type),
    format: str(row.format),
    eventIds,
    payloadJson: str(row.payload_json),
    error: str(row.error),
    attempts: num(row.attempts),
    createdAt: str(row.created_at),
    replayedAt: nullableStr(row.replayed_at),
    replayCount: num(row.replay_count),
  };
}

function toRetentionPolicy(row: Row): WorkspaceRetentionPolicyRow {
  return {
    workspaceId: str(row.workspace_id),
    traceRetentionDays: num(row.trace_retention_days),
    evidenceRetentionDays: num(row.evidence_retention_days),
    runRetentionDays: num(row.run_retention_days),
    scanRetentionDays: num(row.scan_retention_days),
    desktopRetentionDays: num(row.desktop_retention_days),
    backupRetentionDays: num(row.backup_retention_days),
    legalHold: num(row.legal_hold) === 1,
    legalHoldReason: nullableStr(row.legal_hold_reason),
    legalHoldSetBy: nullableStr(row.legal_hold_set_by),
    legalHoldSetAt: nullableStr(row.legal_hold_set_at),
    updatedBy: str(row.updated_by),
    updatedAt: str(row.updated_at),
  };
}

function toDeletionReceipt(row: Row): DeletionReceiptRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    policyJson: str(row.policy_json),
    cutoffsJson: str(row.cutoffs_json),
    deletedJson: str(row.deleted_json),
    totalDeleted: num(row.total_deleted),
    digest: str(row.digest),
    signature: nullableStr(row.signature),
    signerFingerprint: nullableStr(row.signer_fingerprint),
    previousReceiptDigest: nullableStr(row.previous_digest),
    restoreExpiryAt: str(row.restore_expiry_at),
    purgedAt: str(row.purged_at),
    purgedBy: str(row.purged_by),
    source: str(row.source) as DeletionReceiptRow["source"],
    createdAt: str(row.created_at),
  };
}
