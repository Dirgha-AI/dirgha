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

/**
 * A stored schedule, mirrored field-for-field from web's `ScheduleDto` in
 * dirgha-web `src/lib/controlPlaneContract.ts` (the shape the control-plane
 * schedules API returns). The server computes `nextRunAt` for a valid,
 * enabled cron expression; execution itself happens only via an executor
 * configured on the server — nothing runs from this list.
 */
export interface ScheduleDto {
  id: string;
  workspaceId: string;
  name: string;
  cronExpr: string;
  command: string;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduleRequest {
  name: string;
  cronExpr: string;
  command: string;
  enabled?: boolean;
}

export interface UpdateScheduleRequest {
  name?: string;
  cronExpr?: string;
  command?: string;
  enabled?: boolean;
}

export type SkillScanVerdict = "clean" | "findings" | "error";

export interface SkillScanFindingDto {
  ruleId: string;
  severity: string;
  file: string;
  line: number;
  message: string;
}

/**
 * A skill stored by the control plane for a workspace. Mirrors the CP skill
 * DTO (`skillDto` in `packages/control-plane/src/state/routes.ts`); the scan
 * fields are null/false until the first server scan records a verdict. A
 * server that predates the scan fields sends none of them, and `asSkill`
 * normalises that absence the same way — never a fabricated verdict.
 */
export interface SkillDto {
  id: string;
  workspaceId: string;
  name: string;
  trigger: string;
  body: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string | null;
  scanVerdict: SkillScanVerdict | null;
  scanFindings: SkillScanFindingDto[] | null;
  scanAt: string | null;
  scanError: string | null;
  scanTruncated: boolean;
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

export function asSchedule(value: unknown): ScheduleDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.name !== "string") return null;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    name: value.name,
    cronExpr: asString(value.cronExpr),
    command: asString(value.command),
    enabled: value.enabled === true,
    lastRunAt: typeof value.lastRunAt === "string" ? value.lastRunAt : null,
    nextRunAt: typeof value.nextRunAt === "string" ? value.nextRunAt : null,
    createdBy: asString(value.createdBy),
    createdAt: asString(value.createdAt),
    updatedAt: asString(value.updatedAt),
  };
}

function asSkillScanFinding(value: unknown): SkillScanFindingDto | null {
  if (!isRecord(value)) return null;
  const finding: SkillScanFindingDto = {
    ruleId: asString(value.ruleId),
    severity: asString(value.severity),
    file: asString(value.file),
    line: typeof value.line === "number" && value.line > 0 ? value.line : 0,
    message: asString(value.message),
  };
  return finding.ruleId || finding.file || finding.message ? finding : null;
}

export function asSkill(value: unknown): SkillDto | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.name !== "string") return null;
  const verdict = value.scanVerdict;
  return {
    id: value.id,
    workspaceId: asString(value.workspaceId),
    name: value.name,
    trigger: asString(value.trigger),
    body: asString(value.body),
    enabled: value.enabled === true,
    createdAt: asString(value.createdAt),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
    scanVerdict:
      verdict === "clean" || verdict === "findings" || verdict === "error" ? verdict : null,
    scanFindings: Array.isArray(value.scanFindings)
      ? value.scanFindings
          .map(asSkillScanFinding)
          .filter((finding): finding is SkillScanFindingDto => finding !== null)
      : null,
    scanAt: typeof value.scanAt === "string" ? value.scanAt : null,
    scanError: typeof value.scanError === "string" ? value.scanError : null,
    scanTruncated: value.scanTruncated === true,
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
