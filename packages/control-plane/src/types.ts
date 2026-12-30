/**
 * Shared domain types for the control plane. Route slices import these; the
 * public API contract is `dirgha-web/src/lib/controlPlaneContract.ts`.
 */

export type Role = "owner" | "admin" | "approver" | "viewer";

/** Billing rails understood by the control plane. Mock is server-config only. */
export type BillingProviderId = "stripe" | "razorpay" | "mock";

export const ROLE_RANK: Record<Role, number> = {
  viewer: 1,
  approver: 2,
  admin: 3,
  owner: 4,
};

export interface UserRow {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface SessionRow {
  id: string;
  userId: string;
  tokenHash: string;
  csrfHash: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  userAgent: string | null;
  /** Last successful re-authentication for this session; null until stepped up. */
  stepUpAt: string | null;
  /** How that re-authentication happened (currently only "password"). */
  stepUpMethod: string | null;
}

export interface WorkspaceRow {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  createdAt: string;
}

export interface MembershipRow {
  workspaceId: string;
  userId: string;
  role: Role;
  createdAt: string;
}

export interface WorkspaceMembershipView extends WorkspaceRow {
  role: Role;
}

export interface ApiTokenRow {
  id: string;
  workspaceId: string;
  name: string;
  tokenPrefix: string;
  tokenHash: string;
  role: Role;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface WorkspaceKeyRow {
  workspaceId: string;
  publicKeyPem: string;
  privateKeyCiphertext: string;
  keyFingerprint: string;
  algorithm: string;
  createdAt: string;
}

export interface PolicyRow {
  id: string;
  workspaceId: string;
  name: string;
  starterKey: string | null;
  manifestJson: string;
  signedManifestJson: string | null;
  status: "draft" | "signed";
  signerFingerprint: string | null;
  createdBy: string;
  createdAt: string;
  signedAt: string | null;
}

/**
 * `expired_unowned` is the honest fifth state: the window closed on an
 * approval that was routed to nobody, so the audit can show that no one was
 * ever asked.
 */
export type ApprovalStatus = "pending" | "approved" | "refused" | "expired" | "expired_unowned";

/** Canonical UN4 status exposed alongside the legacy status column. */
export type CanonicalApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export type ApprovalNotify = "none" | "email";

export type NotifyStatus = "sent" | "skipped" | "failed";

export interface ApprovalRow {
  id: string;
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  inputJson: string;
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
  decisionTicketJson: string | null;
  requestedBy: string | null;
  assigneeUserId: string | null;
  assigneeRole: string | null;
  notify: ApprovalNotify;
  notifyStatus: NotifyStatus | null;
  notifyReason: string | null;
  kind?: string;
  riskLevel?: string;
  resourceSummary?: string | null;
  diffRef?: string | null;
  contextRef?: string | null;
  requesterKind?: string;
  requesterLabel?: string | null;
  stepUpRequired?: boolean;
  stepUpMethods?: string[];
  decisionIdempotencyKey?: string | null;
  decisionStepUpJson?: string | null;
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  cancelReason?: string | null;
  cancelIdempotencyKey?: string | null;
  auditRef?: string | null;
  receiptRef?: string | null;
  recordDigest?: string | null;
  /** m-of-n quorum threshold; both null keeps the single-approver path. */
  quorumM?: number | null;
  quorumN?: number | null;
}

export interface ApprovalVoteRow {
  id: string;
  workspaceId: string;
  approvalId: string;
  approverId: string;
  decision: "approve" | "deny";
  note: string | null;
  signature: string;
  ticketJson: string | null;
  /** Ring key fingerprint that verified `ticketJson`; null without a ring. */
  approverKeyFingerprint: string | null;
  /** S2 ticket nonce; the durable replay ledger. Null without a ring. */
  ticketNonce: string | null;
  /** Ticket format version (e.g. `lokahi.s2.v1`); null without a ring. */
  ticketVersion: string | null;
  stepUpJson: string | null;
  idempotencyKey: string | null;
  votedAt: string;
}

export interface ApprovalAuditRow {
  id: string;
  workspaceId: string;
  approvalId: string;
  action: "approve" | "deny" | "cancel" | "expire";
  actor: string;
  decisionStatus: string;
  reason: string | null;
  idempotencyKey: string | null;
  auditRef: string;
  receiptRef: string | null;
  payloadJson: string;
  prevHash: string;
  entryHash: string;
  createdAt: string;
}

export interface TraceRow {
  id: string;
  workspaceId: string;
  source: "cli" | "gateway" | "lokahi" | "demo" | "api";
  traceId: string;
  entryCount: number;
  chainHead: string;
  signerFingerprint: string | null;
  bundleJson: string;
  publicKeyPem: string;
  valid: number;
  verificationReason: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface EvidenceBundleRow {
  id: string;
  workspaceId: string;
  bundleId: string | null;
  bundleDigest: string;
  receiptCount: number;
  signerFingerprint: string | null;
  bundleJson: string;
  publicKeyPem: string;
  verified: number;
  createdBy: string | null;
  createdAt: string;
}

export interface ScanRow {
  id: string;
  workspaceId: string;
  kind: "arniko-json" | "sarif" | "cyclonedx" | "openvex" | "csaf";
  tool: string;
  toolVersion: string | null;
  target: string | null;
  findingCount: number;
  coverageJson: string;
  statesJson: string;
  evidenceJson: string;
  createdBy: string | null;
  createdAt: string;
}

export interface PublishedArtifactRow {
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

export interface EventRow {
  id: string;
  workspaceId: string;
  type: string;
  payloadJson: string;
  createdAt: string;
  /** Monotonic per-workspace sequence; never reused after a purge. */
  seq: number;
}

export interface OAuthIdentityRow {
  id: string;
  userId: string;
  provider: string;
  providerUserId: string;
  email: string;
  displayName: string | null;
  avatarUrl: string | null;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface OAuthStateRow {
  stateHash: string;
  provider: string;
  codeVerifier: string;
  redirectUri: string;
  redirectAfter: string | null;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  /** OIDC only: the nonce the ID token must echo. */
  nonce: string | null;
}

export interface WorkspacePlanRow {
  workspaceId: string;
  plan: string;
  status: string;
  provider: string | null;
  externalCustomerId: string | null;
  externalSubscriptionId: string | null;
  /** Seat limit for this workspace, set from the plan entitlement on create/upgrade. */
  seats: number;
  /**
   * Instant the paid term lapses (ISO), or `null` for community. A renewing
   * subscription carries the end of its paid period plus a short grace window,
   * refreshed by `invoice.paid` / `customer.subscription.*`, so a missed
   * cancellation fails closed at the term instead of granting access forever.
   */
  expiresAt: string | null;
  updatedAt: string;
}

export interface BillingOrderRow {
  id: string;
  workspaceId: string;
  provider: string;
  kind: string;
  amountMinor: number;
  currency: string;
  status: string;
  externalId: string | null;
  checkoutUrl: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BillingWebhookEventRow {
  id: string;
  provider: string;
  eventId: string;
  eventType: string;
  receivedAt: string;
}

/**
 * The local mirror of a hosted subscription. Razorpay is the system of record
 * for status and the paid period; this row is a cache with exactly the fields
 * the entitlement predicate needs, plus enough audit to explain a change.
 */
/** What one reconciliation decision did to a cached subscription row. */
export type BillingReconciliationAction = "repaired" | "unresolved" | "failed";

/** How a repair moved paid access, judged at the moment of the repair. */
export type BillingReconciliationDirection = "grant" | "revoke" | "update";

/**
 * One append-only audit record from a reconciliation run: a drift that was
 * repaired, a mismatch a human must decide, or a subscription whose provider
 * read failed. No-drift checks write nothing, so the table stays an action log.
 */
export interface BillingReconciliationAuditRow {
  id: string;
  runId: string;
  workspaceId: string;
  provider: string;
  subscriptionId: string;
  action: BillingReconciliationAction;
  /** Set only for `repaired`; `null` for unresolved/failed rows. */
  direction: BillingReconciliationDirection | null;
  /** Bounded code: the drift cause, the undecidable reason, or the error code. */
  reason: string;
  fromStatus: string | null;
  toStatus: string | null;
  fromCurrentEnd: string | null;
  toCurrentEnd: string | null;
  fromPaidCount: number | null;
  toPaidCount: number | null;
  checkedAt: string;
  createdAt: string;
}

export interface WorkspaceEntitlementRow {
  workspaceId: string;
  provider: string;
  plan: string;
  subscriptionId: string | null;
  /** Mirrors the provider's own status, e.g. `active`, `pending`, `cancelled`. */
  providerStatus: string;
  /** End of the paid period (ISO), straight from the provider. NULL = no access. */
  currentEnd: string | null;
  /** Monotonic provider counter, used as the out-of-order guard. */
  paidCount: number;
  graceDays: number;
  lastEventId: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type LeadConfirmation = "sent" | "skipped" | "failed";

export type LeadStatus = "pending" | "confirmed" | "unsubscribed";

export type LeadInterest = "security" | "releases" | "contributing" | "roadmap" | "partnerships";

export interface LeadRow {
  id: string;
  email: string;
  source: string;
  createdAt: string;
  confirmation: LeadConfirmation;
  confirmationReason: string | null;
  interests: LeadInterest[];
  status: LeadStatus;
  confirmTokenHash: string | null;
  tokenExpiresAt: string | null;
  confirmedAt: string | null;
  unsubscribedAt: string | null;
}

export type ContactDeliveryStatus = "pending" | "sent" | "failed" | "skipped" | "spam";

export interface ContactSubmissionRow {
  id: string;
  name: string;
  email: string;
  company: string | null;
  source: string;
  message: string;
  status: ContactDeliveryStatus;
  attempts: number;
  deliveryReason: string | null;
  /** Truncated SHA-256 of the client address, for abuse audit only. */
  ipHash: string | null;
  userAgent: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserSettingsRow {
  userId: string;
  settingsJson: string;
  updatedAt: string;
}

export interface WorkspaceSettingsRow {
  workspaceId: string;
  settingsJson: string;
  updatedAt: string;
}

export type SpecStatus = "draft" | "approved";

export interface WorkspaceSpecRow {
  id: string;
  workspaceId: string;
  threadId: string | null;
  title: string;
  prompt: string;
  planMarkdown: string;
  targetFilesJson: string;
  status: SpecStatus;
  createdAt: string;
  updatedAt: string;
}

export interface OAuthTokenRow {
  userId: string;
  provider: string;
  tokenCiphertext: string;
  scope: string | null;
  createdAt: string;
  updatedAt: string;
}

export type IdentityKind = "session" | "token";

export interface Identity {
  kind: IdentityKind;
  userId: string;
  email: string;
  name: string;
  /** Present for cookie sessions. */
  sessionId?: string;
  /** Present for API tokens. */
  tokenId?: string;
  workspaceId?: string;
  /** Highest role of an API token or of a workspace session. */
  role?: Role;
}

// ── durable agents, threads, messages, memories and runs ──────────────────

export interface AgentRow {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  systemPrompt: string;
  model: string;
  status: string;
  lastActiveAt: string | null;
  createdAt: string;
}

export interface AgentThreadRow {
  id: string;
  workspaceId: string;
  agentId: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentMessageRow {
  id: string;
  threadId: string;
  workspaceId: string;
  role: string;
  content: string;
  toolCallsJson: string;
  artifactsJson: string;
  recalledMemoryIdsJson: string;
  traceId: string | null;
  model: string | null;
  createdAt: string;
}

export interface AgentMemoryRow {
  id: string;
  workspaceId: string;
  agentId: string | null;
  scope: string;
  category: string;
  content: string;
  sourceThreadId: string | null;
  pinned: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentRunRow {
  id: string;
  workspaceId: string;
  agentId: string;
  threadId: string;
  goal: string;
  stepsJson: string;
  status: string;
  createdAt: string;
  completedAt: string | null;
}

export interface WorkspaceInstructionRow {
  workspaceId: string;
  scope: string;
  content: string;
  updatedAt: string;
}

export interface WorkspaceSkillRow {
  id: string;
  workspaceId: string;
  name: string;
  trigger: string;
  body: string;
  enabled: number;
  createdAt: string;
}

export interface WorkspaceIssueRow {
  id: string;
  workspaceId: string;
  key: string;
  title: string;
  status: string;
  priority: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeviceRow {
  id: string;
  workspaceId: string;
  userId: string;
  hostname: string;
  platform: string;
  repo: string | null;
  branch: string | null;
  modelsJson: string;
  lastSeenAt: string;
}

// ── bidirectional device task queue ─────────────────────────────────────────

export type DeviceTaskAction = "git_status" | "git_diff" | "npm_test" | "read_file";
export type DeviceTaskStatus = "pending" | "running" | "completed" | "refused";
export type DeviceTaskVerdict = "ALLOW" | "REFUSE";

export interface DeviceTaskRow {
  id: string;
  workspaceId: string;
  deviceId: string;
  action: DeviceTaskAction;
  argsJson: string;
  status: DeviceTaskStatus;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  output: string | null;
  reason: string | null;
  verdict: DeviceTaskVerdict | null;
  signedTraceJson: string | null;
  signerPublicKeyPem: string | null;
  signerFingerprint: string | null;
}

// ── team layer: shareable run records, shares, comments, invites ────────────

export type RunVerdictStatus = "pass" | "fail" | "skip" | "blocked";

export interface RunVerdict {
  id: string;
  status: RunVerdictStatus;
  detail: string | null;
}

export interface RunArtifact {
  name: string;
  path: string | null;
}

export interface RunRecordRow {
  id: string;
  workspaceId: string;
  title: string;
  verdictsJson: string;
  /** RFC 8785 canonical trace bundle, exactly as submitted and verified. */
  traceBundleJson: string | null;
  tracePublicKeyPem: string | null;
  /** Ingest verdict (1/0); null when the record carries no trace. */
  traceValid: number | null;
  traceReason: string | null;
  transcript: string | null;
  artifactsJson: string;
  createdBy: string;
  createdAt: string;
}

export interface RunShareRow {
  id: string;
  runId: string;
  workspaceId: string;
  tokenHash: string;
  tokenPrefix: string;
  redact: number;
  expiresAt: string | null;
  createdBy: string;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface RunCommentRow {
  id: string;
  runId: string;
  workspaceId: string;
  targetKind: "run" | "entry";
  targetId: string | null;
  replyTo: string | null;
  body: string;
  authorUserId: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export interface WorkspaceInviteRow {
  id: string;
  workspaceId: string;
  email: string;
  role: Role;
  tokenHash: string;
  tokenPrefix: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedBy: string | null;
  revokedAt: string | null;
}

// ── generic OIDC (enterprise SSO) ───────────────────────────────────────────

/** A workspace role this deployment's SSO granted, and the claim that granted it. */
export interface OidcRoleGrantRow {
  workspaceId: string;
  userId: string;
  role: Role;
  groupName: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One verified back-channel logout, kept so a replay can be recognised. */
export interface OidcLogoutEventRow {
  id: string;
  issuer: string;
  subject: string | null;
  sessionId: string | null;
  jwtId: string;
  revokedSessions: number;
  receivedAt: string;
}

// ── mobile pairing & device management ────────────────────────────────────

/** One short-lived, single-use pairing code. `codeHash` is the SHA-256 of the code's secret half. */
export interface PairingCodeRow {
  id: string;
  codeHash: string;
  userId: string;
  deviceName: string;
  platform: string | null;
  createdAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  redeemedSessionId: string | null;
  failedAttempts: number;
}

/** A phone or tablet paired through a pairing code, bound to one session. */
export interface PairedDeviceRow {
  id: string;
  userId: string;
  name: string;
  platform: string | null;
  sessionId: string | null;
  pushToken: string | null;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

// ── ENT-INTEGRATIONS: key versions, SIEM, retention ───────────────────────

/** One version of a workspace signing key. Only public material leaves the server. */
export interface WorkspaceKeyVersionRow {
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
  retiredAt: string | null;
  revokedAt: string | null;
}

/** One workspace's SIEM sink configuration. The secret is stored sealed. */
export interface SiemConfigRow {
  workspaceId: string;
  enabled: boolean;
  sinkType: "webhook" | "syslog";
  format: "json" | "cef";
  url: string | null;
  host: string | null;
  port: number | null;
  transport: "tcp" | "udp" | "tls" | null;
  secretCiphertext: string | null;
  batchSize: number;
  updatedBy: string;
  updatedAt: string;
}

/** Replay-safe export position for one workspace. */
export interface SiemCheckpointRow {
  workspaceId: string;
  /** Event `seq` of the last acknowledged event (monotonic, never a rowid). */
  lastSeq: number;
  lastSequence: number;
  lastEventId: string | null;
  lastDigest: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  lastDeliveryAt: string | null;
  updatedAt: string;
}

/** A batch the destination permanently refused, kept for replay. */
export interface SiemDeadLetterRow {
  id: string;
  workspaceId: string;
  sinkType: string;
  format: string;
  eventIds: string[];
  payloadJson: string;
  error: string;
  attempts: number;
  createdAt: string;
  replayedAt: string | null;
  replayCount: number;
}

/** Per-workspace TTL retention policy and legal hold. */
export interface WorkspaceRetentionPolicyRow {
  workspaceId: string;
  traceRetentionDays: number;
  evidenceRetentionDays: number;
  runRetentionDays: number;
  scanRetentionDays: number;
  desktopRetentionDays: number;
  backupRetentionDays: number;
  legalHold: boolean;
  legalHoldReason: string | null;
  legalHoldSetBy: string | null;
  legalHoldSetAt: string | null;
  updatedBy: string;
  updatedAt: string;
}

/** Signed evidence of one workspace purge. */
export interface DeletionReceiptRow {
  id: string;
  workspaceId: string;
  policyJson: string;
  cutoffsJson: string;
  deletedJson: string;
  totalDeleted: number;
  digest: string;
  signature: string | null;
  signerFingerprint: string | null;
  /** Digest of the workspace's previous deletion receipt; null for the first. */
  previousReceiptDigest: string | null;
  restoreExpiryAt: string;
  purgedAt: string;
  purgedBy: string;
  source: "primary" | "restored_backup";
  createdAt: string;
}
