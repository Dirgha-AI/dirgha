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

export interface EventRow {
  id: string;
  workspaceId: string;
  type: string;
  payloadJson: string;
  createdAt: string;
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
