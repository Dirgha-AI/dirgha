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

export function asApproval(value: unknown): ApprovalRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.tool !== "string") return null;
  const status = asString(value.status, "pending");
  if (!["pending", "approved", "refused", "expired"].includes(status)) return null;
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
