/**
 * Shared domain types for the control plane. Route slices import these; the
 * public API contract is `dirgha-web/src/lib/controlPlaneContract.ts`.
 */

export type Role = "owner" | "admin" | "approver" | "viewer";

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

export type ApprovalStatus = "pending" | "approved" | "refused" | "expired";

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
}

export interface WorkspacePlanRow {
  workspaceId: string;
  plan: string;
  status: string;
  provider: string | null;
  externalCustomerId: string | null;
  externalSubscriptionId: string | null;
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

export type LeadConfirmation = "sent" | "skipped" | "failed";

export interface LeadRow {
  id: string;
  email: string;
  source: string;
  createdAt: string;
  confirmation: LeadConfirmation;
  confirmationReason: string | null;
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
