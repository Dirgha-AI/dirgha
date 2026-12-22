/**
 * Wire types for the Dirgha Control Plane, mirrored from
 * `packages/control-plane/src/{traces,approvals,routes}.ts`.
 *
 * These are the shapes the API actually returns, not a convenient summary of
 * them: `GET /api/v1/traces/:id` hands back the whole stored bundle so the
 * desktop can re-verify it locally and post a mutated copy back, and an
 * approval carries its Ed25519 decision ticket so the drawer can show what a
 * decision was bound to. Anything the client cannot parse is rejected at the
 * boundary rather than rendered half-known.
 */

export type TraceVerdict = "ALLOW" | "REFUSE" | "ESCALATE" | "APPROVED" | "INFO";

export type TraceEntryKind = "manifest" | "policy_decision" | "approval" | "note";

export type ApprovalStatus = "pending" | "approved" | "refused" | "expired";

export type TraceSource = "cli" | "gateway" | "lokahi" | "demo" | "api";

export interface TraceEntry {
  seq: number;
  ts: string;
  kind: TraceEntryKind;
  subject: string;
  verdict: TraceVerdict;
  reason: string;
  detail: Record<string, unknown> | null;
  prevHash: string;
  hash: string;
}

export interface TraceVerification {
  valid: boolean;
  chainValid?: boolean;
  signatureValid?: boolean;
  /** Entries hashed and checked; on failure, the count reached before the stop. */
  checkedCount: number;
  /** Zero-based index of the first entry that failed. */
  failedIndex?: number;
  reason?: string;
}

export interface TraceRecord {
  id: string;
  workspaceId: string;
  source: TraceSource | string;
  traceId: string;
  entryCount: number;
  chainHead: string;
  signerFingerprint: string | null;
  valid: boolean;
  verificationReason: string | null;
  createdAt: string;
  publicKeyPem: string;
  entries: TraceEntry[];
  /** The signed RFC 8785 bundle exactly as stored; what Verify re-checks. */
  document: Record<string, unknown>;
}

export interface TraceLedger {
  traces: TraceRecord[];
  counts: { total: number; valid: number; invalid: number };
}

/** One persisted quorum vote, as the control plane serializes it. */
export interface ApprovalVote {
  approverId: string;
  decision: "approve" | "deny";
  note: string | null;
  votedAt: string;
  approverKeyFingerprint: string | null;
  ticketVersion: string | null;
  stepUpVerified: boolean | null;
}

/** m-of-n progress derived by the server from persisted votes only. */
export interface ApprovalQuorum {
  m: number;
  n: number;
  met: number;
  approvers: string[];
  satisfied: boolean;
}

export interface ApprovalRecord {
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
  /** Computed by the server at read time; still re-derived against a synced clock. */
  secondsRemaining: number;
  /** Canonical UN4 fields, present when the control plane exposes them. */
  kind?: string;
  riskLevel?: string;
  canonicalStatus?: "pending" | "approved" | "denied" | "expired" | "cancelled";
  resource?: { summary: string; diffRef: string | null; contextRef: string | null };
  requester?: { id: string; kind: string; label?: string };
  stepUp?: { required: boolean; methods: string[] };
  auditRef?: string | null;
  receiptRef?: string | null;
  /** Present only on a record created with an m-of-n policy. */
  quorum?: ApprovalQuorum;
  /** Persisted votes, oldest first; absent on the historic single-approver path. */
  votes?: ApprovalVote[];
}

export interface ApprovalQueue {
  approvals: ApprovalRecord[];
  /** The server's clock when the list was built; the drawer counts against it. */
  serverTime: string;
}

export type PolicyStatus = "draft" | "signed";

/** One tool rule from a policy manifest's `tools` table, as the pane shows it. */
export interface PolicyToolRule {
  tool: string;
  /** The manifest's own class word (`read` / `write` / `irreversible`), kept verbatim. */
  toolClass: string;
  /** Argument names the rule binds, in manifest order. */
  args: string[];
  pathScope: string | null;
  /** Deny patterns across every constrained argument. */
  denyCount: number;
  maxMatches: number | null;
}

export interface PolicyRecord {
  id: string;
  name: string;
  status: PolicyStatus;
  starterKey: string | null;
  signerFingerprint: string | null;
  signedAt: string | null;
  /** `manifest_version` from the manifest, when it carries one. */
  manifestVersion: string | null;
  expires: string | null;
  frameworks: string[];
  rules: PolicyToolRule[];
}

export interface PolicyList {
  policies: PolicyRecord[];
}

export interface ControlPlaneEvent {
  id: string;
  workspaceId: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

export interface ControlPlaneUser {
  id: string;
  email: string;
  name: string;
}

export interface ControlPlaneWorkspace {
  id: string;
  name: string;
  slug: string;
  role?: string;
}

export interface ControlPlaneIdentity {
  user: ControlPlaneUser;
  workspaces: ControlPlaneWorkspace[];
}

/** One paired device from `GET /api/v1/workspaces/:id/devices`. */
export interface ControlPlaneDevice {
  id: string;
  workspaceId: string;
  hostname: string;
  platform: string;
  repo: string | null;
  branch: string | null;
  lastSeenAt: string | null;
}

/** One API token from `GET /api/v1/workspaces/:id/tokens`; never the hash. */
export interface ControlPlaneApiToken {
  id: string;
  workspaceId: string;
  name: string;
  tokenPrefix: string;
  role: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface HealthResponse {
  status: string;
  service: string;
  version: string;
  time: string;
}

export interface DecisionResponse {
  approval: ApprovalRecord;
}

/** The one place a decision can be sent from. */
export type ApprovalDecision = "approve" | "refuse";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asTraceEntry(value: unknown): TraceEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.seq !== "number" || typeof value.hash !== "string") return null;
  return {
    seq: value.seq,
    ts: asString(value.ts),
    kind: asString(value.kind) as TraceEntryKind,
    subject: asString(value.subject),
    verdict: asString(value.verdict).toUpperCase() as TraceVerdict,
    reason: asString(value.reason),
    detail: isRecord(value.detail) ? value.detail : null,
    prevHash: asString(value.prevHash),
    hash: value.hash,
  };
}

export function asTraceRecord(value: unknown): TraceRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !isRecord(value.document)) return null;
  const entries = Array.isArray(value.entries)
    ? value.entries.map(asTraceEntry).filter((entry): entry is TraceEntry => entry !== null)
    : [];
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    source: asString(value.source, "api"),
    traceId: asString(value.traceId),
    entryCount: typeof value.entryCount === "number" ? value.entryCount : entries.length,
    chainHead: asString(value.chainHead),
    signerFingerprint: typeof value.signerFingerprint === "string" ? value.signerFingerprint : null,
    valid: value.valid === true,
    verificationReason: typeof value.verificationReason === "string" ? value.verificationReason : null,
    createdAt: asString(value.createdAt),
    publicKeyPem: asString(value.publicKeyPem),
    entries,
    document: value.document,
  };
}

const CANONICAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
] as const;

const APPROVAL_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;

function asApprovalQuorum(value: unknown): ApprovalQuorum | null {
  if (!isRecord(value)) return null;
  const { m, n, met } = value;
  if (typeof m !== "number" || !Number.isInteger(m) || m < 1) return null;
  if (typeof n !== "number" || !Number.isInteger(n) || n < m) return null;
  if (typeof met !== "number" || !Number.isInteger(met) || met < 0) return null;
  if (!Array.isArray(value.approvers)) return null;
  if (!value.approvers.every((entry): entry is string => typeof entry === "string")) return null;
  if (typeof value.satisfied !== "boolean") return null;
  return { m, n, met, approvers: [...value.approvers], satisfied: value.satisfied };
}

function asApprovalVotes(value: unknown): ApprovalVote[] | null {
  if (!Array.isArray(value)) return null;
  const votes: ApprovalVote[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (typeof entry.approverId !== "string" || entry.approverId.length === 0) return null;
    if (entry.decision !== "approve" && entry.decision !== "deny") return null;
    if (typeof entry.votedAt !== "string") return null;
    votes.push({
      approverId: entry.approverId,
      decision: entry.decision,
      note: typeof entry.note === "string" ? entry.note : null,
      votedAt: entry.votedAt,
      approverKeyFingerprint:
        typeof entry.approverKeyFingerprint === "string" ? entry.approverKeyFingerprint : null,
      ticketVersion: typeof entry.ticketVersion === "string" ? entry.ticketVersion : null,
      stepUpVerified:
        typeof entry.stepUpVerified === "boolean" ? entry.stepUpVerified : null,
    });
  }
  return votes;
}

export function asApproval(value: unknown): ApprovalRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.tool !== "string") return null;
  const status = asString(value.status, "pending");
  if (!["pending", "approved", "refused", "expired"].includes(status)) return null;

  // Canonical fields are validated strictly when present: an unknown enum or a
  // wrong-typed nested shape is refused at the boundary rather than rendered
  // half-known. Absent fields stay absent so a legacy response still parses.
  if (value.kind !== undefined && typeof value.kind !== "string") return null;
  if (
    value.riskLevel !== undefined &&
    !(APPROVAL_RISK_LEVELS as readonly string[]).includes(value.riskLevel as string)
  ) {
    return null;
  }
  if (
    value.canonicalStatus !== undefined &&
    !(CANONICAL_STATUSES as readonly string[]).includes(value.canonicalStatus as string)
  ) {
    return null;
  }
  if (value.resource !== undefined) {
    if (!isRecord(value.resource)) return null;
    if (typeof value.resource.summary !== "string") return null;
    if (value.resource.diffRef !== undefined && value.resource.diffRef !== null && typeof value.resource.diffRef !== "string") {
      return null;
    }
    if (value.resource.contextRef !== undefined && value.resource.contextRef !== null && typeof value.resource.contextRef !== "string") {
      return null;
    }
  }
  if (value.requester !== undefined) {
    if (!isRecord(value.requester)) return null;
    if (typeof value.requester.id !== "string" || value.requester.id.length === 0) return null;
    if (typeof value.requester.kind !== "string" || value.requester.kind.length === 0) return null;
    if (value.requester.label !== undefined && typeof value.requester.label !== "string") return null;
  }
  if (value.stepUp !== undefined) {
    if (!isRecord(value.stepUp)) return null;
    if (typeof value.stepUp.required !== "boolean") return null;
    if (!Array.isArray(value.stepUp.methods)) return null;
    if (!value.stepUp.methods.every((method): method is string => typeof method === "string")) {
      return null;
    }
  }
  if (value.auditRef !== undefined && value.auditRef !== null && typeof value.auditRef !== "string") {
    return null;
  }
  if (value.receiptRef !== undefined && value.receiptRef !== null && typeof value.receiptRef !== "string") {
    return null;
  }
  const quorum = value.quorum === undefined || value.quorum === null ? undefined : asApprovalQuorum(value.quorum);
  if (value.quorum !== undefined && value.quorum !== null && quorum === null) return null;
  const votes = value.votes === undefined ? undefined : asApprovalVotes(value.votes);
  if (value.votes !== undefined && votes === null) return null;

  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    tool: value.tool,
    action: asString(value.action),
    target: asString(value.target),
    input: value.input,
    hostDigest: asString(value.hostDigest),
    ruleId: typeof value.ruleId === "string" ? value.ruleId : null,
    ttlSeconds: typeof value.ttlSeconds === "number" ? value.ttlSeconds : 45,
    requestedAt: asString(value.requestedAt),
    expiresAt: asString(value.expiresAt),
    status: status as ApprovalStatus,
    decidedAt: typeof value.decidedAt === "string" ? value.decidedAt : null,
    decidedBy: typeof value.decidedBy === "string" ? value.decidedBy : null,
    decisionNote: typeof value.decisionNote === "string" ? value.decisionNote : null,
    decisionSignature:
      typeof value.decisionSignature === "string" ? value.decisionSignature : null,
    secondsRemaining:
      typeof value.secondsRemaining === "number" ? value.secondsRemaining : 0,
    ...(typeof value.kind === "string" ? { kind: value.kind } : {}),
    ...(typeof value.riskLevel === "string" ? { riskLevel: value.riskLevel } : {}),
    ...(typeof value.canonicalStatus === "string"
      ? { canonicalStatus: value.canonicalStatus as NonNullable<ApprovalRecord["canonicalStatus"]> }
      : {}),
    ...(isRecord(value.resource)
      ? {
          resource: {
            summary: asString(value.resource.summary),
            diffRef: typeof value.resource.diffRef === "string" ? value.resource.diffRef : null,
            contextRef: typeof value.resource.contextRef === "string" ? value.resource.contextRef : null,
          },
        }
      : {}),
    ...(isRecord(value.requester)
      ? {
          requester: {
            id: asString(value.requester.id),
            kind: asString(value.requester.kind),
            ...(typeof value.requester.label === "string" ? { label: value.requester.label } : {}),
          },
        }
      : {}),
    ...(isRecord(value.stepUp)
      ? {
          stepUp: {
            required: value.stepUp.required === true,
            methods: Array.isArray(value.stepUp.methods)
              ? value.stepUp.methods.filter((m): m is string => typeof m === "string")
              : [],
          },
        }
      : {}),
    ...(typeof value.auditRef === "string" ? { auditRef: value.auditRef } : {}),
    ...(typeof value.receiptRef === "string" ? { receiptRef: value.receiptRef } : {}),
    ...(quorum ? { quorum } : {}),
    ...(votes ? { votes } : {}),
  };
}

function asPolicyRule(tool: string, value: unknown): PolicyToolRule | null {
  if (!isRecord(value)) return null;
  const constraints = isRecord(value.constraints) ? value.constraints : null;
  const deny = constraints && isRecord(constraints.deny) ? constraints.deny : null;
  let denyCount = 0;
  if (deny) {
    for (const patterns of Object.values(deny)) {
      if (Array.isArray(patterns)) denyCount += patterns.length;
    }
  }
  return {
    tool,
    toolClass: asString(value.class, "unknown") || "unknown",
    args: isRecord(value.args) ? Object.keys(value.args) : [],
    pathScope:
      constraints && typeof constraints.path_scope === "string"
        ? constraints.path_scope
        : null,
    denyCount,
    maxMatches:
      constraints && typeof constraints.max_matches === "number"
        ? constraints.max_matches
        : null,
  };
}

/**
 * One policy as `GET /api/v1/policies` returns it. The signed manifest is the
 * enforced document, so its tools table wins when both are present; a record
 * with no readable tools table is still a policy, just one with no rules this
 * pane can name — never invented rules.
 */
export function asPolicyRecord(value: unknown): PolicyRecord | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  const manifest = isRecord(value.signedManifest)
    ? value.signedManifest
    : isRecord(value.manifest)
      ? value.manifest
      : {};
  const tools = isRecord(manifest.tools) ? manifest.tools : {};
  const rules = Object.entries(tools)
    .map(([tool, rule]) => asPolicyRule(tool, rule))
    .filter((rule): rule is PolicyToolRule => rule !== null)
    .sort((left, right) => left.tool.localeCompare(right.tool));
  return {
    id: value.id,
    name: asString(value.name) || value.id,
    status: value.status === "signed" ? "signed" : "draft",
    starterKey: typeof value.starterKey === "string" ? value.starterKey : null,
    signerFingerprint:
      typeof value.signerFingerprint === "string" ? value.signerFingerprint : null,
    signedAt: typeof value.signedAt === "string" ? value.signedAt : null,
    manifestVersion:
      typeof manifest.manifest_version === "string" ? manifest.manifest_version : null,
    expires: typeof manifest.expires === "string" ? manifest.expires : null,
    frameworks: Array.isArray(manifest.frameworks)
      ? manifest.frameworks.filter((entry): entry is string => typeof entry === "string")
      : [],
    rules,
  };
}

export function asVerification(value: unknown): TraceVerification | null {
  if (!isRecord(value) || typeof value.valid !== "boolean") return null;
  return {
    valid: value.valid,
    chainValid: typeof value.chainValid === "boolean" ? value.chainValid : undefined,
    signatureValid:
      typeof value.signatureValid === "boolean" ? value.signatureValid : undefined,
    checkedCount: typeof value.checkedCount === "number" ? value.checkedCount : 0,
    failedIndex: typeof value.failedIndex === "number" ? value.failedIndex : undefined,
    reason: typeof value.reason === "string" ? value.reason : undefined,
  };
}

/**
 * One stored canonical evidence bundle, as `GET /api/v1/evidence/bundles`
 * lists it. `verified` is the flag recorded at ingest; this pane shows it
 * as stored and never re-derives a verdict of its own.
 */
export interface EvidenceBundleSummary {
  id: string;
  workspaceId: string;
  bundleId: string | null;
  bundleDigest: string;
  receiptCount: number;
  signerFingerprint: string | null;
  verified: boolean;
  createdAt: string;
}

export interface EvidenceBundleDetail extends EvidenceBundleSummary {
  /** The canonical bundle document exactly as stored, checkpoint included. */
  document: Record<string, unknown>;
}

export interface EvidenceBundleList {
  bundles: EvidenceBundleSummary[];
}

/**
 * `GET /api/v1/stack/health`: the lockfile projection. Fields the lock does
 * not carry are `null` here and named in `unknowns`; a missing lockfile
 * arrives as `stack: null` with the reason in `unknowns`, never as invented
 * module state.
 */
export interface StackHealthModule {
  name: string;
  version: string | null;
  apiVersion: number | null;
  artifactDigest: string | null;
  sourceCommit: string | null;
}

export interface StackHealthService {
  name: string;
  /** Always "unknown" from this server: it does not supervise stack services. */
  readiness: string;
  healthTarget: Record<string, unknown> | null;
}

export interface StackHealth {
  workspaceId: string;
  generatedAt: string;
  status: string;
  service: { name: string; version: string; database: string };
  receiptSchema: string;
  bundleSchema: string;
  checkpointSchema: string;
  stack: {
    source: string;
    schema: string;
    contract: string;
    profile: string | null;
    createdAt: string | null;
    signaturePresent: boolean;
    modules: StackHealthModule[];
    policy: { pack: string | null; mode: string | null; digest: string | null };
    evidence: { receipt: string | null; export: string | null };
    controlPlane: { enabled: boolean | null };
    services: StackHealthService[];
  } | null;
  unknowns: string[];
}

export function asEvidenceBundleSummary(value: unknown): EvidenceBundleSummary | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    bundleId: typeof value.bundleId === "string" ? value.bundleId : null,
    bundleDigest: asString(value.bundleDigest),
    receiptCount: typeof value.receiptCount === "number" ? value.receiptCount : 0,
    signerFingerprint: typeof value.signerFingerprint === "string" ? value.signerFingerprint : null,
    verified: value.verified === true,
    createdAt: asString(value.createdAt),
  };
}

export function asEvidenceBundleDetail(value: unknown): EvidenceBundleDetail | null {
  const summary = asEvidenceBundleSummary(value);
  if (!summary || !isRecord(value) || !isRecord((value as Record<string, unknown>).document)) {
    return null;
  }
  return { ...summary, document: (value as Record<string, unknown>).document as Record<string, unknown> };
}

function asStackHealthModule(value: unknown): StackHealthModule | null {
  if (!isRecord(value) || typeof value.name !== "string") return null;
  return {
    name: value.name,
    version: typeof value.version === "string" ? value.version : null,
    apiVersion: typeof value.apiVersion === "number" ? value.apiVersion : null,
    artifactDigest: typeof value.artifactDigest === "string" ? value.artifactDigest : null,
    sourceCommit: typeof value.sourceCommit === "string" ? value.sourceCommit : null,
  };
}

export function asStackHealth(value: unknown): StackHealth | null {
  if (!isRecord(value) || typeof value.workspaceId !== "string") return null;
  const service = isRecord(value.service) ? value.service : {};
  let stack: StackHealth["stack"] = null;
  if (isRecord(value.stack)) {
    const raw = value.stack;
    const policy = isRecord(raw.policy) ? raw.policy : {};
    const evidence = isRecord(raw.evidence) ? raw.evidence : {};
    const controlPlane = isRecord(raw.controlPlane) ? raw.controlPlane : {};
    stack = {
      source: asString(raw.source),
      schema: asString(raw.schema),
      contract: asString(raw.contract),
      profile: typeof raw.profile === "string" ? raw.profile : null,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : null,
      signaturePresent: raw.signaturePresent === true,
      modules: Array.isArray(raw.modules)
        ? raw.modules
            .map(asStackHealthModule)
            .filter((entry): entry is StackHealthModule => entry !== null)
        : [],
      policy: {
        pack: typeof policy.pack === "string" ? policy.pack : null,
        mode: typeof policy.mode === "string" ? policy.mode : null,
        digest: typeof policy.digest === "string" ? policy.digest : null,
      },
      evidence: {
        receipt: typeof evidence.receipt === "string" ? evidence.receipt : null,
        export: typeof evidence.export === "string" ? evidence.export : null,
      },
      controlPlane: {
        enabled: typeof controlPlane.enabled === "boolean" ? controlPlane.enabled : null,
      },
      services: Array.isArray(raw.services)
        ? raw.services.flatMap((entry) =>
            isRecord(entry) && typeof entry.name === "string"
              ? [
                  {
                    name: entry.name,
                    readiness: asString(entry.readiness, "unknown"),
                    healthTarget: isRecord(entry.healthTarget) ? entry.healthTarget : null,
                  },
                ]
              : [],
          )
        : [],
    };
  }
  return {
    workspaceId: value.workspaceId,
    generatedAt: asString(value.generatedAt),
    status: asString(value.status, "unknown"),
    service: {
      name: asString(service.name),
      version: asString(service.version),
      database: asString(service.database),
    },
    receiptSchema: asString(value.receiptSchema),
    bundleSchema: asString(value.bundleSchema),
    checkpointSchema: asString(value.checkpointSchema),
    stack,
    unknowns: Array.isArray(value.unknowns)
      ? value.unknowns.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

export function asControlPlaneEvent(value: unknown): ControlPlaneEvent | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.type !== "string") return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    type: value.type,
    payload: value.payload,
    createdAt: asString(value.createdAt),
  };
}

// ── Avatars ────────────────────────────────────────────────────────────────
//
// Wire types mirrored from `packages/control-plane/src/avatars/{routes,store,
// templates}.ts`. Avatars are workspace-scoped; every instruction edit records
// an immutable version row. A response row that does not name an id/name or
// carries an unknown status/thinking/memory enum is refused rather than shown
// half-known.

export const AVATAR_STATUSES = ["idle", "working", "paused", "archived"] as const;
export type AvatarStatus = (typeof AVATAR_STATUSES)[number];

export const AVATAR_THINKING_LEVELS = ["low", "medium", "high"] as const;
export type AvatarThinkingLevel = (typeof AVATAR_THINKING_LEVELS)[number];

export const AVATAR_MEMORY_SCOPES = ["workspace", "agent"] as const;
export type AvatarMemoryScope = (typeof AVATAR_MEMORY_SCOPES)[number];

export interface AvatarDto {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  instructions: string;
  instructionsVersion: number;
  model: string;
  thinkingLevel: AvatarThinkingLevel;
  status: AvatarStatus;
  avatarColor: string;
  policyProfile: string;
  memoryScope: AvatarMemoryScope;
  budgetCents: number;
  spentCents: number;
  capabilities: string[];
  templateId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string | null;
}

export interface AvatarVersionDto {
  id: string;
  avatarId: string;
  version: number;
  instructions: string;
  changedBy: string | null;
  changeNote: string | null;
  createdAt: string;
}

export interface AvatarTemplateDto {
  id: string;
  name: string;
  role: string;
  description: string;
  instructions: string;
  thinkingLevel: AvatarThinkingLevel;
  avatarColor: string;
  policyProfile: string;
  memoryScope: AvatarMemoryScope;
  capabilities: string[];
}

/**
 * Body for `POST /api/v1/workspaces/:wid/avatars`. With `templateId` the server
 * builds role/instructions/policy from the template and `role` is ignored;
 * without it, `role` and `instructions` are required alongside `name`/`model`.
 */
export interface CreateAvatarRequest {
  name: string;
  model: string;
  role?: string;
  instructions?: string;
  thinkingLevel?: AvatarThinkingLevel;
  avatarColor?: string;
  policyProfile?: string;
  memoryScope?: AvatarMemoryScope;
  budgetCents?: number;
  capabilities?: string[];
  templateId?: string;
}

export interface UpdateAvatarPatch {
  name?: string;
  role?: string;
  instructions?: string;
  model?: string;
  thinkingLevel?: AvatarThinkingLevel;
  status?: AvatarStatus;
  avatarColor?: string;
  policyProfile?: string;
  memoryScope?: AvatarMemoryScope;
  budgetCents?: number;
  capabilities?: string[];
  changeNote?: string | null;
}

export interface AvatarList {
  avatars: AvatarDto[];
  count: number;
}

export interface AvatarDetail {
  avatar: AvatarDto;
  versions: AvatarVersionDto[];
}

export interface AvatarVersionList {
  versions: AvatarVersionDto[];
}

export interface AvatarTemplateList {
  templates: AvatarTemplateDto[];
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function asAvatarDto(value: unknown): AvatarDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  if (!oneOf(value.status, AVATAR_STATUSES)) return null;
  if (!oneOf(value.thinkingLevel, AVATAR_THINKING_LEVELS)) return null;
  if (!oneOf(value.memoryScope, AVATAR_MEMORY_SCOPES)) return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    name: value.name,
    role: asString(value.role),
    instructions: asString(value.instructions),
    instructionsVersion: finiteOr(value.instructionsVersion, 0),
    model: asString(value.model),
    thinkingLevel: value.thinkingLevel,
    status: value.status,
    avatarColor: asString(value.avatarColor),
    policyProfile: asString(value.policyProfile),
    memoryScope: value.memoryScope,
    budgetCents: finiteOr(value.budgetCents, 0),
    spentCents: finiteOr(value.spentCents, 0),
    capabilities: Array.isArray(value.capabilities)
      ? value.capabilities.filter((entry): entry is string => typeof entry === "string")
      : [],
    templateId: typeof value.templateId === "string" ? value.templateId : null,
    createdBy: typeof value.createdBy === "string" ? value.createdBy : null,
    createdAt: asString(value.createdAt),
    updatedAt: asString(value.updatedAt),
    lastActiveAt: typeof value.lastActiveAt === "string" ? value.lastActiveAt : null,
  };
}

export function asAvatarVersionDto(value: unknown): AvatarVersionDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.version !== "number" || !Number.isFinite(value.version)) return null;
  return {
    id: value.id,
    avatarId: asString(value.avatarId),
    version: value.version,
    instructions: asString(value.instructions),
    changedBy: typeof value.changedBy === "string" ? value.changedBy : null,
    changeNote: typeof value.changeNote === "string" ? value.changeNote : null,
    createdAt: asString(value.createdAt),
  };
}

export function asAvatarTemplateDto(value: unknown): AvatarTemplateDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  if (!oneOf(value.thinkingLevel, AVATAR_THINKING_LEVELS)) return null;
  if (!oneOf(value.memoryScope, AVATAR_MEMORY_SCOPES)) return null;
  return {
    id: value.id,
    name: value.name,
    role: asString(value.role),
    description: asString(value.description),
    instructions: asString(value.instructions),
    thinkingLevel: value.thinkingLevel,
    avatarColor: asString(value.avatarColor),
    policyProfile: asString(value.policyProfile),
    memoryScope: value.memoryScope,
    capabilities: Array.isArray(value.capabilities)
      ? value.capabilities.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

// ── Avatar teams, tasks, memory, computers, automations ────────────────────
//
// Wire types mirrored from `packages/control-plane/src/avatars/{team-routes,
// team-store,memory-routes,computer-routes,computer-store}.ts`,
// `automations/{routes,store}.ts`, `agents/routes.ts` (`memoryDto`) and the
// usage route in `avatars/routes.ts`. Rows without their required ids/enums
// are refused at the boundary; list reads drop unreadable rows rather than
// rendering them half-known.

export const TEAM_MEMBER_ROLES = ["captain", "specialist"] as const;
export type TeamMemberRole = (typeof TEAM_MEMBER_ROLES)[number];

export const AVATAR_TASK_STATUSES = [
  "queued",
  "working",
  "waiting",
  "complete",
  "failed",
  "cancelled",
] as const;
export type AvatarTaskStatus = (typeof AVATAR_TASK_STATUSES)[number];

export const AVATAR_MEMORY_CATEGORIES = ["fact", "decision", "preference", "constraint"] as const;
export type AvatarMemoryCategory = (typeof AVATAR_MEMORY_CATEGORIES)[number];

export const AVATAR_COMPUTER_KINDS = [
  "worktree",
  "local",
  "docker",
  "remote",
  "laptop",
  "workstation",
  "server",
  "gpu",
  "robot",
] as const;
export type AvatarComputerKind = (typeof AVATAR_COMPUTER_KINDS)[number];

export const AVATAR_COMPUTER_STATUSES = [
  "offline",
  "ready",
  "busy",
  "takeover",
  "online",
  "revoked",
] as const;
export type AvatarComputerStatus = (typeof AVATAR_COMPUTER_STATUSES)[number];

export const AVATAR_COMPUTER_HEARTBEAT_STATUSES = ["online", "ready", "busy", "offline"] as const;
export type AvatarComputerHeartbeatStatus =
  (typeof AVATAR_COMPUTER_HEARTBEAT_STATUSES)[number];

export const AUTOMATION_TRIGGER_TYPES = ["interval", "cron", "webhook"] as const;
export type AutomationTriggerType = (typeof AUTOMATION_TRIGGER_TYPES)[number];

export const AUTOMATION_RUN_STATUSES = [
  "queued",
  "running",
  "waiting",
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type AutomationRunStatus = (typeof AUTOMATION_RUN_STATUSES)[number];

export const AUTOMATION_RUN_TRIGGERS = ["schedule", "manual", "webhook"] as const;
export type AutomationRunTrigger = (typeof AUTOMATION_RUN_TRIGGERS)[number];

export const CAPTAIN_TOOLS = ["set_child_instructions", "set_child_model", "archive_child"] as const;
export type CaptainTool = (typeof CAPTAIN_TOOLS)[number];

export interface TeamDto {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  leadAvatarId: string | null;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemberAvatarDto {
  id: string;
  name: string;
  role: string;
  status: string;
  model: string;
}

export interface TeamMemberDto {
  avatarId: string;
  memberRole: TeamMemberRole;
  joinedAt: string;
  avatar: TeamMemberAvatarDto;
}

export interface TeamMentionDto {
  avatarId: string;
  name: string;
}

export interface TeamMessageDto {
  id: string;
  teamId: string;
  workspaceId: string;
  senderAvatarId: string | null;
  senderUserId: string | null;
  content: string;
  mentions: TeamMentionDto[];
  taskId: string | null;
  createdAt: string;
}

export interface TeamTaskDto {
  id: string;
  workspaceId: string;
  teamId: string | null;
  avatarId: string | null;
  title: string;
  description: string;
  status: AvatarTaskStatus;
  createdBy: string | null;
  creatorType: "user" | "avatar";
  sourceMessageId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface TeamList {
  teams: TeamDto[];
  count: number;
}

export interface TeamDetail {
  team: TeamDto;
  members: TeamMemberDto[];
  messages: TeamMessageDto[];
  tasks: TeamTaskDto[];
}

export interface TeamMessageList {
  messages: TeamMessageDto[];
}

export interface TeamMessagePostResult {
  message: TeamMessageDto;
  delegatedTasks: TeamTaskDto[];
}

export interface CreateAvatarTeamRequest {
  name: string;
  description?: string;
  leadAvatarId?: string | null;
}

export interface UpdateAvatarTeamPatch {
  name?: string;
  description?: string;
  leadAvatarId?: string | null;
}

export interface AddAvatarTeamMemberRequest {
  avatarId: string;
  memberRole?: TeamMemberRole;
}

export interface PostAvatarTeamMessageRequest {
  content: string;
  senderAvatarId?: string | null;
}

export interface FleetAvatarDto {
  id: string;
  name: string;
  role: string;
  status: string;
  model: string;
  instructionsVersion: number;
}

export interface CaptainListFleetRequest {
  actorAvatarId: string;
}

export interface CaptainFleetList {
  fleet: FleetAvatarDto[];
}

export interface CaptainActInput {
  actorAvatarId: string;
  tool: CaptainTool;
  targetAvatarId: string;
  payload?: Record<string, unknown> | null;
}

export interface CaptainActResult {
  status: string;
  approvalId: string;
  approval: ApprovalRecord;
}

export interface AvatarTaskList {
  tasks: TeamTaskDto[];
  count: number;
}

export interface CreateAvatarTaskRequest {
  title: string;
  description?: string;
  avatarId?: string | null;
  teamId?: string | null;
  status?: AvatarTaskStatus;
}

export interface UpdateAvatarTaskPatch {
  status?: AvatarTaskStatus;
  title?: string;
  description?: string;
  avatarId?: string | null;
}

export interface AvatarMemoryDto {
  id: string;
  workspaceId: string;
  agentId: string;
  scope: AvatarMemoryScope;
  category: string;
  content: string;
  sourceThreadId: string | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AvatarMemoryList {
  memories: AvatarMemoryDto[];
  count: number;
}

export interface CreateAvatarMemoryRequest {
  content: string;
  category?: AvatarMemoryCategory;
  pinned?: boolean;
}

export interface UpdateAvatarMemoryPatch {
  content?: string;
  category?: AvatarMemoryCategory;
  pinned?: boolean;
}

export interface AvatarMemoryWriteResult {
  memory: AvatarMemoryDto;
  created: boolean;
  traceId: string | null;
}

export interface AvatarComputerDto {
  id: string;
  workspaceId: string;
  avatarId: string;
  ownerId?: string | null;
  label: string;
  kind: AvatarComputerKind;
  status: AvatarComputerStatus;
  rootPath: string | null;
  capabilities: string[];
  arch?: string | null;
  gpu?: string | null;
  tools?: string[];
  lastSeenAt: string | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  takeoverBy: string | null;
  takeoverAt: string | null;
  revokedAt?: string | null;
  connection?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface AvatarComputerList {
  computers: AvatarComputerDto[];
  count: number;
}

export interface CreateAvatarComputerRequest {
  label: string;
  kind?: AvatarComputerKind;
  rootPath?: string | null;
  capabilities?: string[] | { arch?: string | null; gpu?: string | null; tools?: string[] };
  arch?: string | null;
  gpu?: string | null;
  tools?: string[];
  connection?: Record<string, unknown> | null;
}

export interface HeartbeatAvatarComputerRequest {
  status?: AvatarComputerHeartbeatStatus;
}

export interface RecordAvatarUsageRequest {
  cents: number;
  note?: string;
}

export interface RecordAvatarUsageResult {
  avatar: AvatarDto;
}

export interface AutomationDto {
  id: string;
  workspaceId: string;
  name: string;
  prompt: string;
  triggerType: AutomationTriggerType;
  schedule: string | null;
  timezone: string;
  enabled: boolean;
  avatarId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

export interface AutomationList {
  automations: AutomationDto[];
}

/**
 * Create/update bodies mirror `packages/control-plane/src/automations/routes.ts`.
 * A webhook trigger has no schedule; interval and cron triggers require one.
 * The plaintext hook token exists only in the create response.
 */
export interface CreateAutomationRequest {
  name: string;
  prompt: string;
  triggerType: AutomationTriggerType;
  schedule?: string;
  timezone?: string;
}

export interface CreateAutomationResult {
  automation: AutomationDto;
  hookToken: string | null;
}

export interface UpdateAutomationRequest {
  name?: string;
  prompt?: string;
  schedule?: string;
  enabled?: boolean;
}

/** One queued run row, as `automationRunDto` returns it. */
export interface AutomationRunDto {
  id: string;
  automationId: string;
  workspaceId: string;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  runId: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export function asTeamDto(value: unknown): TeamDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    name: value.name,
    description: asString(value.description),
    leadAvatarId:
      typeof value.leadAvatarId === "string" && value.leadAvatarId.length > 0
        ? value.leadAvatarId
        : null,
    memberCount: finiteOr(value.memberCount, 0),
    createdAt: asString(value.createdAt),
    updatedAt: asString(value.updatedAt),
  };
}

export function asTeamMemberDto(value: unknown): TeamMemberDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.avatarId !== "string" || value.avatarId.length === 0) return null;
  if (!oneOf(value.memberRole, TEAM_MEMBER_ROLES)) return null;
  if (!isRecord(value.avatar)) return null;
  if (typeof value.avatar.id !== "string" || value.avatar.id.length === 0) return null;
  if (typeof value.avatar.name !== "string" || value.avatar.name.length === 0) return null;
  return {
    avatarId: value.avatarId,
    memberRole: value.memberRole,
    joinedAt: asString(value.joinedAt),
    avatar: {
      id: value.avatar.id,
      name: value.avatar.name,
      role: asString(value.avatar.role),
      status: asString(value.avatar.status),
      model: asString(value.avatar.model),
    },
  };
}

function asTeamMention(value: unknown): TeamMentionDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.avatarId !== "string" || typeof value.name !== "string") return null;
  return { avatarId: value.avatarId, name: value.name };
}

export function asTeamMessageDto(value: unknown): TeamMessageDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.content !== "string") return null;
  return {
    id: value.id,
    teamId: asString(value.teamId),
    workspaceId: asString(value.workspaceId),
    senderAvatarId:
      typeof value.senderAvatarId === "string" && value.senderAvatarId.length > 0
        ? value.senderAvatarId
        : null,
    senderUserId:
      typeof value.senderUserId === "string" && value.senderUserId.length > 0
        ? value.senderUserId
        : null,
    content: value.content,
    mentions: Array.isArray(value.mentions)
      ? value.mentions
          .map(asTeamMention)
          .filter((mention): mention is TeamMentionDto => mention !== null)
      : [],
    taskId:
      typeof value.taskId === "string" && value.taskId.length > 0 ? value.taskId : null,
    createdAt: asString(value.createdAt),
  };
}

export function asTeamTaskDto(value: unknown): TeamTaskDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.title !== "string" || value.title.length === 0) return null;
  if (!oneOf(value.status, AVATAR_TASK_STATUSES)) return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    teamId: typeof value.teamId === "string" && value.teamId.length > 0 ? value.teamId : null,
    avatarId:
      typeof value.avatarId === "string" && value.avatarId.length > 0 ? value.avatarId : null,
    title: value.title,
    description: asString(value.description),
    status: value.status,
    createdBy: typeof value.createdBy === "string" ? value.createdBy : null,
    creatorType: value.creatorType === "avatar" ? "avatar" : "user",
    sourceMessageId:
      typeof value.sourceMessageId === "string" ? value.sourceMessageId : null,
    createdAt: asString(value.createdAt),
    updatedAt: asString(value.updatedAt),
    completedAt: typeof value.completedAt === "string" ? value.completedAt : null,
  };
}

export function asFleetAvatarDto(value: unknown): FleetAvatarDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  return {
    id: value.id,
    name: value.name,
    role: asString(value.role),
    status: asString(value.status),
    model: asString(value.model),
    instructionsVersion: finiteOr(value.instructionsVersion, 0),
  };
}

export function asCaptainActResult(value: unknown): CaptainActResult | null {
  if (!isRecord(value)) return null;
  if (typeof value.status !== "string" || value.status.length === 0) return null;
  if (typeof value.approvalId !== "string" || value.approvalId.length === 0) return null;
  const approval = asApproval(value.approval);
  if (!approval) return null;
  return { status: value.status, approvalId: value.approvalId, approval };
}

export function asAvatarMemoryDto(value: unknown): AvatarMemoryDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.content !== "string" || value.content.length === 0) return null;
  if (typeof value.category !== "string" || value.category.length === 0) return null;
  if (!oneOf(value.scope, AVATAR_MEMORY_SCOPES)) return null;
  if (typeof value.pinned !== "boolean") return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    agentId: asString(value.agentId),
    scope: value.scope,
    category: value.category,
    content: value.content,
    sourceThreadId: typeof value.sourceThreadId === "string" ? value.sourceThreadId : null,
    pinned: value.pinned,
    createdAt: asString(value.createdAt),
    updatedAt: asString(value.updatedAt),
  };
}

export function asAvatarComputerDto(value: unknown): AvatarComputerDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.label !== "string" || value.label.length === 0) return null;
  if (!oneOf(value.kind, AVATAR_COMPUTER_KINDS)) return null;
  if (!oneOf(value.status, AVATAR_COMPUTER_STATUSES)) return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    avatarId: asString(value.avatarId),
    label: value.label,
    kind: value.kind,
    status: value.status,
    rootPath:
      typeof value.rootPath === "string" && value.rootPath.length > 0 ? value.rootPath : null,
    capabilities: Array.isArray(value.capabilities)
      ? value.capabilities.filter((entry): entry is string => typeof entry === "string")
      : [],
    lastSeenAt: typeof value.lastSeenAt === "string" ? value.lastSeenAt : null,
    takeoverBy:
      typeof value.takeoverBy === "string" && value.takeoverBy.length > 0
        ? value.takeoverBy
        : null,
    takeoverAt: typeof value.takeoverAt === "string" ? value.takeoverAt : null,
    createdAt: asString(value.createdAt),
    updatedAt: asString(value.updatedAt),
  };
}

export function asAutomationDto(value: unknown): AutomationDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  if (!oneOf(value.triggerType, AUTOMATION_TRIGGER_TYPES)) return null;
  if (typeof value.enabled !== "boolean") return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    name: value.name,
    prompt: asString(value.prompt),
    triggerType: value.triggerType,
    schedule: typeof value.schedule === "string" && value.schedule.length > 0 ? value.schedule : null,
    timezone: asString(value.timezone),
    enabled: value.enabled,
    avatarId:
      typeof value.avatarId === "string" && value.avatarId.length > 0 ? value.avatarId : null,
    createdBy: typeof value.createdBy === "string" ? value.createdBy : null,
    createdAt: asString(value.createdAt),
    updatedAt: asString(value.updatedAt),
    lastRunAt:
      typeof value.lastRunAt === "string" && value.lastRunAt.length > 0 ? value.lastRunAt : null,
    nextRunAt:
      typeof value.nextRunAt === "string" && value.nextRunAt.length > 0 ? value.nextRunAt : null,
  };
}

export function asDevice(value: unknown): ControlPlaneDevice | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.hostname !== "string" || value.hostname.length === 0) return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    hostname: value.hostname,
    platform: asString(value.platform),
    repo: typeof value.repo === "string" ? value.repo : null,
    branch: typeof value.branch === "string" ? value.branch : null,
    lastSeenAt: typeof value.lastSeenAt === "string" ? value.lastSeenAt : null,
  };
}

export function asApiToken(value: unknown): ControlPlaneApiToken | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  if (typeof value.tokenPrefix !== "string" || value.tokenPrefix.length === 0) return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    name: value.name,
    tokenPrefix: value.tokenPrefix,
    role: asString(value.role),
    createdAt: asString(value.createdAt),
    lastUsedAt: typeof value.lastUsedAt === "string" ? value.lastUsedAt : null,
    revokedAt: typeof value.revokedAt === "string" ? value.revokedAt : null,
  };
}

/** Refuse a run row without its ids/statuses instead of rendering it half-known. */
export function asAutomationRunDto(value: unknown): AutomationRunDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.automationId !== "string" || value.automationId.length === 0) return null;
  if (!oneOf(value.status, AUTOMATION_RUN_STATUSES)) return null;
  if (!oneOf(value.trigger, AUTOMATION_RUN_TRIGGERS)) return null;
  return {
    id: value.id,
    automationId: value.automationId,
    workspaceId: asString(value.workspaceId),
    status: value.status,
    trigger: value.trigger,
    runId: typeof value.runId === "string" && value.runId.length > 0 ? value.runId : null,
    error: typeof value.error === "string" && value.error.length > 0 ? value.error : null,
    createdAt: asString(value.createdAt),
    startedAt: typeof value.startedAt === "string" ? value.startedAt : null,
    finishedAt: typeof value.finishedAt === "string" ? value.finishedAt : null,
  };
}

// ── Organization reads (Settings → Policy / Members / Billing / Activity) ───
//
// Wire types mirrored from `packages/control-plane/src/workspaces/routes.ts`
// (`GET /members`), `billing/routes.ts` (`GET /billing/status`) and
// `runs/routes.ts` (`GET /runs`). Every parser refuses a row that is missing
// what the pane needs to name it, so an unreadable entry is dropped (or the
// whole read is rejected) instead of rendered half-known.

export const WORKSPACE_ROLES = ["owner", "admin", "approver", "viewer"] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

/** One membership from `GET /api/v1/workspaces/:id/members`. */
export interface WorkspaceMember {
  userId: string;
  email: string;
  role: WorkspaceRole;
  createdAt: string;
}

export function asWorkspaceMember(value: unknown): WorkspaceMember | null {
  if (!isRecord(value)) return null;
  if (typeof value.userId !== "string" || value.userId.length === 0) return null;
  if (!oneOf(value.role, WORKSPACE_ROLES)) return null;
  return {
    userId: value.userId,
    email: asString(value.email),
    role: value.role,
    createdAt: asString(value.createdAt),
  };
}

/** One order row from the billing status response's `orders` list. */
export interface BillingOrder {
  id: string;
  provider: string;
  kind: string;
  amountMinor: number;
  currency: string;
  status: string;
  createdAt: string;
}

/** The hosted subscription mirror; fields the server omitted stay null. */
export interface BillingEntitlement {
  plan: string;
  provider: string;
  providerStatus: string;
  currentEnd: string | null;
  accessEndsAt: string | null;
  hasPaidAccess: boolean;
  paidCount: number;
  graceDays: number;
}

/**
 * `GET /api/v1/billing/status`. Read-only: this client lists the plan the
 * server holds; it never opens a checkout or changes a subscription.
 */
export interface BillingStatus {
  workspaceId: string;
  plan: string;
  status: string;
  expiresAt: string | null;
  provider: string;
  hasPaidAccess: boolean;
  entitlement: BillingEntitlement | null;
  orders: BillingOrder[];
}

function asBillingOrder(value: unknown): BillingOrder | null {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.length === 0) return null;
  return {
    id: value.id,
    provider: asString(value.provider),
    kind: asString(value.kind),
    amountMinor: finiteOr(value.amountMinor, 0),
    currency: asString(value.currency),
    status: asString(value.status),
    createdAt: asString(value.createdAt),
  };
}

function asBillingEntitlement(value: unknown): BillingEntitlement | null {
  if (!isRecord(value)) return null;
  return {
    plan: asString(value.plan),
    provider: asString(value.provider),
    providerStatus: asString(value.providerStatus),
    currentEnd: typeof value.currentEnd === "string" ? value.currentEnd : null,
    accessEndsAt: typeof value.accessEndsAt === "string" ? value.accessEndsAt : null,
    hasPaidAccess: value.hasPaidAccess === true,
    paidCount: finiteOr(value.paidCount, 0),
    graceDays: finiteOr(value.graceDays, 0),
  };
}

export function asBillingStatus(value: unknown): BillingStatus | null {
  if (!isRecord(value) || typeof value.workspaceId !== "string" || value.workspaceId.length === 0) {
    return null;
  }
  if (typeof value.plan !== "string" || typeof value.status !== "string") return null;
  return {
    workspaceId: value.workspaceId,
    plan: value.plan,
    status: value.status,
    expiresAt: typeof value.expiresAt === "string" ? value.expiresAt : null,
    provider: asString(value.provider),
    hasPaidAccess: value.hasPaidAccess === true,
    entitlement: asBillingEntitlement(value.entitlement),
    orders: Array.isArray(value.orders)
      ? value.orders
          .map(asBillingOrder)
          .filter((order): order is BillingOrder => order !== null)
      : [],
  };
}

/** One run row from `GET /api/v1/runs`; the list omits its bundle document. */
export interface ActivityRun {
  id: string;
  title: string;
  outcome: string;
  counts: { total: number; pass: number; fail: number; skip: number; blocked: number };
  artifactCount: number;
  commentCount: number;
  createdBy: string;
  createdAt: string;
}

export interface ActivityLedger {
  runs: ActivityRun[];
  counts: { total: number; passing: number; failing: number; shared: number };
}

function asRunCounts(value: unknown): ActivityRun["counts"] {
  const record = isRecord(value) ? value : {};
  return {
    total: finiteOr(record.total, 0),
    pass: finiteOr(record.pass, 0),
    fail: finiteOr(record.fail, 0),
    skip: finiteOr(record.skip, 0),
    blocked: finiteOr(record.blocked, 0),
  };
}

function asActivityRun(value: unknown): ActivityRun | null {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.title !== "string" || value.title.length === 0) return null;
  if (typeof value.outcome !== "string" || value.outcome.length === 0) return null;
  return {
    id: value.id,
    title: value.title,
    outcome: value.outcome,
    counts: asRunCounts(value.counts),
    artifactCount: finiteOr(value.artifactCount, 0),
    commentCount: finiteOr(value.commentCount, 0),
    createdBy: asString(value.createdBy),
    createdAt: asString(value.createdAt),
  };
}

export function asActivityLedger(value: unknown): ActivityLedger | null {
  if (!isRecord(value) || !Array.isArray(value.runs)) return null;
  const counts = isRecord(value.counts) ? value.counts : {};
  return {
    runs: value.runs
      .map(asActivityRun)
      .filter((run): run is ActivityRun => run !== null),
    counts: {
      total: finiteOr(counts.total, 0),
      passing: finiteOr(counts.passing, 0),
      failing: finiteOr(counts.failing, 0),
      shared: finiteOr(counts.shared, 0),
    },
  };
}
