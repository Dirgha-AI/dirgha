/**
 * Typed contract shared by every Savvy surface (CLI, desktop, mobile).
 *
 * The computer-use engine is external; surfaces never spawn processes or
 * call the network directly. They talk to a `SavvyTaskClient`, and the
 * adapters in this directory implement it (process CLI, local HTTP, fake).
 * Every error is a `SavvyBridgeError` with a machine-readable code and a
 * visible reason — adapters fail closed instead of guessing.
 */

export type SavvyTarget = "desktop" | "browser" | "terminal" | "phone";

export type TaskPhase =
  | "pending"
  | "running"
  | "paused"
  | "waiting_approval"
  | "stopped"
  | "completed"
  | "failed";

export interface TaskSnapshot {
  taskId: string;
  phase: TaskPhase;
  intent: string;
  target: SavvyTarget | null;
  currentStep: string | null;
  detail: string | null;
  updatedAt: string | null;
}

export type TaskEventKind =
  | "status"
  | "action"
  | "observation"
  | "approval_request"
  | "error"
  | "log";

export type TaskEventLevel = "debug" | "info" | "warn" | "error";

export interface TaskApprovalRequest {
  id: string;
  action: string;
  /** Engine risk class; unknown values are kept verbatim, never guessed. */
  risk: string;
  summary: string;
}

export interface TaskEvent {
  seq: number;
  taskId: string;
  kind: TaskEventKind;
  level: TaskEventLevel;
  message: string;
  at: string | null;
  approval: TaskApprovalRequest | null;
}

export interface TaskScreenshot {
  id: string;
  taskId: string;
  mediaType: "image/png" | "image/jpeg";
  /** Image bytes when the transport returns them; empty for artifact references. */
  data: Uint8Array;
  /** Pixel dimensions when known; 0 when the engine exposes only artifact metadata. */
  width: number;
  height: number;
  capturedAt: string | null;
  /** Engine artifact reference fields (metadata-only screenshot listings). */
  sha256?: string;
  artifactSize?: number;
  artifactName?: string;
  receiptHash?: string;
}

export interface StartTaskInput {
  intent: string;
  target?: SavvyTarget;
  /** Optional caller-chosen id; adapters pass it through, never invent one. */
  taskId?: string;
}

export interface InjectInput {
  taskId: string;
  text: string;
}

export interface RespondInput {
  taskId: string;
  approvalId: string;
  decision: "approve" | "deny";
}

export interface SavvyCapabilities {
  engine: string;
  version: string | null;
  dryRunDefault: boolean;
  taskControl: boolean;
  approvals: boolean;
  screenshots: boolean;
  surfaces: readonly SavvyTarget[];
}

export interface SavvyHealth {
  available: boolean;
  /** Null only when available; otherwise a short human-readable reason. */
  reason: string | null;
  engine: string | null;
  version: string | null;
}

export interface ActionInput {
  kind: string;
  text?: string;
  target?: string;
}

export interface ActionOutcome {
  taskId: string;
  state: TaskPhase;
  status: string;
  code: string;
  reasonCode: string;
  reason: string;
  actionHash: string;
  actionKind: string;
  receiptHash: string | null;
  event: TaskEvent | null;
  artifacts: TaskScreenshot[];
}

export interface ApprovalTicket {
  approvalId: string;
  actionHash: string;
  risk: string;
  gateDecision: string;
  expiresAt: number | null;
  source: string;
  event: TaskEvent | null;
}

export interface InputRequest {
  taskId: string;
  requestId: string;
  state: TaskPhase;
  status: string;
}

export interface SavvyTaskClient {
  health(): Promise<SavvyHealth>;
  capabilities(): Promise<SavvyCapabilities>;
  startTask(input: StartTaskInput): Promise<TaskSnapshot>;
  pause(taskId: string): Promise<TaskSnapshot>;
  stop(taskId: string): Promise<TaskSnapshot>;
  inject(input: InjectInput): Promise<TaskSnapshot>;
  respond(input: RespondInput): Promise<TaskSnapshot>;
  status(taskId: string): Promise<TaskSnapshot>;
  events(taskId: string, options?: { after?: number; limit?: number }): Promise<TaskEvent[]>;
  screenshots(taskId: string): Promise<TaskScreenshot[]>;
}

export type SavvyOperation = keyof SavvyTaskClient;

/** Operations that change machine state and therefore require approval. */
export const MUTATING_SAVVY_OPERATIONS: readonly SavvyOperation[] = [
  "startTask",
  "inject",
  "respond",
];

/**
 * Every machine-readable bridge error code. The engine codes after
 * `unsupported` are the stable list in Dirgha-AI/savvy `docs/task-api.md`
 * (plus the request-framing codes `task_http.py` actually emits). The runtime
 * array exists so the contract test can pin the engine's documented list
 * against it instead of trusting a comment.
 */
export const SAVVY_ERROR_CODES = [
  // Bridge-local codes.
  "engine_unavailable",
  "invalid_endpoint",
  "invalid_response",
  "command_failed",
  "timeout",
  "http_error",
  "not_found",
  "conflict",
  "approval_denied",
  "approval_required",
  "unsupported",
  // Stable engine task API codes (Dirgha-AI/savvy docs/task-api.md).
  "unauthorized",
  "invalid_token_file",
  "task_not_found",
  "task_exists",
  "invalid_transition",
  "invalid_action",
  "invalid_request",
  "invalid_json",
  "invalid_body",
  "invalid_content_length",
  "payload_too_large",
  "length_required",
  "unsupported_transfer_encoding",
  "truncated_body",
  "uri_too_long",
  "gate_block",
  "unknown_request",
  "request_already_answered",
  "unsupported_action",
  "screenshot_unsupported",
  "method_not_allowed",
  "cancelled",
  "internal_error",
] as const;

export type SavvyErrorCode = (typeof SAVVY_ERROR_CODES)[number];

export class SavvyBridgeError extends Error {
  readonly code: SavvyErrorCode;
  readonly reason: string;
  readonly status: number | null;
  readonly engineCode: string | null;

  constructor(
    code: SavvyErrorCode,
    reason: string,
    options?: { cause?: unknown; status?: number; engineCode?: string },
  ) {
    super(reason, options);
    this.name = "SavvyBridgeError";
    this.code = code;
    this.reason = reason;
    this.status = options?.status ?? null;
    this.engineCode = options?.engineCode ?? null;
  }
}

export function isSavvyBridgeError(value: unknown): value is SavvyBridgeError {
  return value instanceof SavvyBridgeError;
}

export function errorReason(cause: unknown): string {
  if (cause instanceof SavvyBridgeError) return `${cause.code}: ${cause.reason}`;
  return cause instanceof Error ? cause.message : String(cause);
}

const TASK_PHASES: readonly TaskPhase[] = [
  "pending",
  "running",
  "paused",
  "waiting_approval",
  "stopped",
  "completed",
  "failed",
];

const TARGETS: readonly SavvyTarget[] = ["desktop", "browser", "terminal", "phone"];

const EVENT_KINDS: readonly TaskEventKind[] = [
  "status",
  "action",
  "observation",
  "approval_request",
  "error",
  "log",
];

const EVENT_LEVELS: readonly TaskEventLevel[] = ["debug", "info", "warn", "error"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Engine timestamps are epoch seconds; accept ISO strings and millisecond inputs too. */
function asIsoTimestamp(value: unknown): string | null {
  if (typeof value === "string") return value.length > 0 ? value : null;
  const numeric = asNumber(value);
  if (numeric === null || numeric <= 0) return null;
  const millis = numeric > 1e12 ? numeric : numeric * 1000;
  const date = new Date(millis);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parsePhase(value: unknown, what: string): TaskPhase {
  const raw = asString(value);
  if (!raw || !TASK_PHASES.includes(raw as TaskPhase)) {
    throw new SavvyBridgeError(
      "invalid_response",
      `${what} has unknown phase: ${String(value)}`,
    );
  }
  return raw as TaskPhase;
}

/**
 * Parse an engine task snapshot. Unknown extra fields are tolerated; a wrong
 * shape fails closed with a typed error naming the offending field instead of
 * producing a half-filled object. Accepts the engine's snake_case status shape
 * and the surface contract's camelCase shape.
 */
export function parseTaskSnapshot(value: unknown): TaskSnapshot {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "task snapshot was not a JSON object");
  }
  const taskId = asString(value.taskId) ?? asString(value.task_id);
  if (!taskId) {
    throw new SavvyBridgeError("invalid_response", "task snapshot is missing taskId");
  }
  const rawPhase = value.phase ?? value.state ?? value.status;
  const phase = parsePhase(rawPhase, "task snapshot");
  const intent = asString(value.intent) ?? asString(value.goal) ?? "";
  const rawTarget = asString(value.target);
  if (rawTarget !== null && !TARGETS.includes(rawTarget as SavvyTarget)) {
    throw new SavvyBridgeError(
      "invalid_response",
      `task snapshot has unknown target: ${rawTarget}`,
    );
  }
  return {
    taskId,
    phase,
    intent,
    target: rawTarget as SavvyTarget | null,
    currentStep: asString(value.currentStep) ?? asString(value.current_step),
    detail: asString(value.detail),
    updatedAt: asIsoTimestamp(value.updatedAt ?? value.updated_at),
  };
}

const ENGINE_STATUS_EVENT_KINDS = new Set([
  "task.created",
  "task.started",
  "task.paused",
  "task.resumed",
  "task.stopped",
  "task.completed",
  "task.failed",
]);

interface EngineEventData {
  [key: string]: unknown;
}

function engineEventMessage(rawKind: string, data: EngineEventData): string {
  const message = asString(data.message);
  if (message !== null && message.length > 0) return message;
  if (ENGINE_STATUS_EVENT_KINDS.has(rawKind)) {
    const suffix = rawKind.slice("task.".length);
    if (rawKind === "task.created") {
      const goal = asString(data.goal) ?? "";
      return goal ? `task created: ${goal}` : "task created";
    }
    const reason = asString(data.reason_code);
    return reason ? `task ${suffix} (${reason})` : `task ${suffix}`;
  }
  const reason = asString(data.reason);
  if (rawKind === "action.result") {
    const kind = asString(data.action_kind) ?? "action";
    const status = asString(data.status) ?? "finished";
    const code = asString(data.reason_code);
    const base = `${kind} ${status}${code ? `: ${code}` : ""}`;
    return reason ? `${base} (${reason})` : base;
  }
  if (rawKind === "action.blocked") {
    const kind = asString(data.action_kind) ?? "action";
    return `action ${kind} blocked${reason ? `: ${reason}` : ""}`;
  }
  if (rawKind === "action.requested") {
    return `action requested: ${asString(data.action_kind) ?? "action"}`;
  }
  if (rawKind === "approval.required") {
    const kind = asString(data.action_kind);
    return `approval required${kind ? ` for ${kind}` : ""}${reason ? `: ${reason}` : ""}`;
  }
  if (rawKind === "approval.issued") {
    const id = asString(data.approval_id) ?? "approval";
    return `approval ${id} issued`;
  }
  if (rawKind === "approval.granted") {
    const kind = asString(data.action_kind);
    return `approval granted${kind ? ` for ${kind}` : ""}`;
  }
  if (rawKind === "approval.denied") {
    return `approval denied${reason ? `: ${reason}` : ""}`;
  }
  if (rawKind === "task.input_requested") {
    return asString(data.prompt) ?? "input requested";
  }
  if (rawKind === "artifact.stored") {
    const kind = asString(data.artifact_kind) ?? "artifact";
    const name = asString(data.artifact_name);
    return name ? `stored ${kind} ${name}` : `stored ${kind}`;
  }
  if (reason !== null) return reason;
  try {
    const encoded = JSON.stringify(data);
    return encoded.length > 480 ? `${encoded.slice(0, 480)}…` : encoded;
  } catch {
    return "";
  }
}

function engineApprovalRequest(
  rawKind: string,
  data: EngineEventData,
  seq: number,
): TaskApprovalRequest | null {
  if (rawKind === "approval.required" || rawKind === "approval.issued") {
    const id =
      asString(data.approval_id) ??
      asString(data.action_hash) ??
      `event-${seq}`;
    const action =
      asString(data.action_kind) ??
      asString(data.action_hash) ??
      "approval";
    const summary =
      asString(data.reason) ??
      asString(data.reason_code) ??
      (rawKind === "approval.issued"
        ? `approval issued${asString(data.expires_at) ? ` until ${asString(data.expires_at)}` : ""}`
        : "");
    return {
      id,
      action,
      risk: asString(data.risk) ?? "unknown",
      summary,
    };
  }
  if (rawKind === "task.input_requested") {
    const id = asString(data.request_id) ?? `request-${seq}`;
    const prompt = asString(data.prompt) ?? "";
    return {
      id,
      action: "input_requested",
      risk: "input",
      summary: prompt,
    };
  }
  return null;
}

function parseEngineTaskEvent(
  value: Record<string, unknown>,
  context: { taskId?: string },
): TaskEvent {
  const seq = asNumber(value.seq);
  if (seq === null) {
    throw new SavvyBridgeError("invalid_response", "task event is missing numeric seq");
  }
  const taskId =
    asString(value.taskId) ??
    asString(value.task_id) ??
    asString(context.taskId);
  if (!taskId) {
    throw new SavvyBridgeError("invalid_response", "task event is missing taskId");
  }
  const rawKind = asString(value.kind);
  if (!rawKind) {
    throw new SavvyBridgeError("invalid_response", "task event is missing kind");
  }
  const data = isRecord(value.data) ? (value.data as EngineEventData) : {};
  let kind: TaskEventKind;
  let defaultLevel: TaskEventLevel = "info";
  if (ENGINE_STATUS_EVENT_KINDS.has(rawKind)) {
    kind = rawKind === "task.failed" ? "error" : "status";
    if (rawKind === "task.failed") defaultLevel = "error";
  } else if (rawKind === "task.injected" || rawKind === "task.responded") {
    kind = "action";
  } else if (rawKind === "task.input_requested") {
    kind = "approval_request";
    defaultLevel = "warn";
  } else if (rawKind === "action.requested") {
    kind = "action";
  } else if (rawKind === "action.result") {
    kind = "action";
    const status = asString(data.status);
    if (status === "needs_approval") defaultLevel = "warn";
    else if (status && status !== "executed" && status !== "dry_run") defaultLevel = "error";
  } else if (rawKind === "action.blocked") {
    kind = "error";
    defaultLevel = "error";
  } else if (rawKind === "approval.required" || rawKind === "approval.issued") {
    kind = "approval_request";
    defaultLevel = rawKind === "approval.required" ? "warn" : "info";
  } else if (rawKind === "approval.granted") {
    kind = "status";
  } else if (rawKind === "approval.denied") {
    kind = "error";
    defaultLevel = "error";
  } else if (rawKind === "artifact.stored") {
    kind = "observation";
  } else {
    kind = "log";
  }
  const levelRaw = asString(value.level);
  const level =
    levelRaw && EVENT_LEVELS.includes(levelRaw as TaskEventLevel)
      ? (levelRaw as TaskEventLevel)
      : defaultLevel;
  return {
    seq,
    taskId,
    kind,
    level,
    message: engineEventMessage(rawKind, data),
    at: asIsoTimestamp(value.at ?? value.ts),
    approval: engineApprovalRequest(rawKind, data, seq),
  };
}

export function parseTaskEvent(
  value: unknown,
  context: { taskId?: string } = {},
): TaskEvent {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "task event was not a JSON object");
  }
  if (
    "data" in value ||
    typeof value.ts === "number" ||
    (typeof value.kind === "string" && !EVENT_KINDS.includes(value.kind as TaskEventKind)) ||
    (value.taskId === undefined && typeof value.task_id === "string")
  ) {
    return parseEngineTaskEvent(value, context);
  }
  const seq = asNumber(value.seq);
  if (seq === null) {
    throw new SavvyBridgeError("invalid_response", "task event is missing numeric seq");
  }
  const kind = asString(value.kind) as TaskEventKind | null;
  if (!kind || !EVENT_KINDS.includes(kind)) {
    throw new SavvyBridgeError(
      "invalid_response",
      `task event has unknown kind: ${String(value.kind)}`,
    );
  }
  const levelRaw = asString(value.level) ?? "info";
  if (!EVENT_LEVELS.includes(levelRaw as TaskEventLevel)) {
    throw new SavvyBridgeError(
      "invalid_response",
      `task event has unknown level: ${levelRaw}`,
    );
  }
  let approval: TaskApprovalRequest | null = null;
  if (value.approval !== null && value.approval !== undefined) {
    if (!isRecord(value.approval)) {
      throw new SavvyBridgeError("invalid_response", "task event approval was not an object");
    }
    const id = asString(value.approval.id);
    const action = asString(value.approval.action);
    if (!id || !action) {
      throw new SavvyBridgeError(
        "invalid_response",
        "approval request is missing id or action",
      );
    }
    approval = {
      id,
      action,
      risk: asString(value.approval.risk) ?? "unknown",
      summary: asString(value.approval.summary) ?? "",
    };
  }
  const taskId = asString(value.taskId) ?? asString(value.task_id) ?? context.taskId;
  if (!taskId) {
    throw new SavvyBridgeError("invalid_response", "task event is missing taskId");
  }
  return {
    seq,
    taskId,
    kind,
    level: levelRaw as TaskEventLevel,
    message: asString(value.message) ?? "",
    at: asIsoTimestamp(value.at),
    approval,
  };
}

const BASE64_PATTERN = /^[A-Za-z0-9+/_-]*={0,2}$/;

function normalizeMediaType(raw: string | null): "image/png" | "image/jpeg" | null {
  if (raw === "image/png" || raw === "image/jpeg") return raw;
  if (raw === "image/jpg") return "image/jpeg";
  return null;
}

export function parseTaskScreenshot(
  value: unknown,
  context: { taskId?: string } = {},
): TaskScreenshot {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "screenshot was not a JSON object");
  }
  const taskId =
    asString(value.taskId) ?? asString(value.task_id) ?? context.taskId;
  if (!taskId) {
    throw new SavvyBridgeError("invalid_response", "screenshot is missing taskId");
  }
  const mediaType = normalizeMediaType(
    asString(value.mediaType) ?? asString(value.media_type),
  );
  if (mediaType === null) {
    throw new SavvyBridgeError(
      "invalid_response",
      `screenshot has unsupported mediaType: ${String(value.mediaType ?? value.media_type)}`,
    );
  }
  const sha256 = asString(value.sha256) ?? asString(value.artifact_sha256);
  const seq = asNumber(value.seq);
  const id =
    asString(value.id) ??
    sha256 ??
    asString(value.artifact_name) ??
    (seq !== null ? `artifact-${Math.trunc(seq)}` : null);
  if (!id) {
    throw new SavvyBridgeError("invalid_response", "screenshot is missing id");
  }
  const base64 = asString(value.base64);
  let data: Uint8Array;
  let width: number;
  let height: number;
  if (base64 !== null) {
    if (!BASE64_PATTERN.test(base64)) {
      throw new SavvyBridgeError("invalid_response", "screenshot base64 is malformed");
    }
    const parsedWidth = asNumber(value.width);
    const parsedHeight = asNumber(value.height);
    if (
      parsedWidth === null ||
      parsedHeight === null ||
      parsedWidth < 0 ||
      parsedHeight < 0
    ) {
      throw new SavvyBridgeError("invalid_response", "screenshot is missing dimensions");
    }
    data = new Uint8Array(Buffer.from(base64, "base64"));
    width = parsedWidth;
    height = parsedHeight;
  } else {
    // The engine task API returns receipt-referenced artifact metadata, never
    // raw bytes or pixel dimensions over HTTP.
    data = new Uint8Array(0);
    width = 0;
    height = 0;
  }
  const shot: TaskScreenshot = {
    id,
    taskId,
    mediaType,
    data,
    width,
    height,
    capturedAt: asIsoTimestamp(value.capturedAt ?? value.ts ?? value.captured_at),
  };
  if (sha256) shot.sha256 = sha256;
  const artifactSize =
    asNumber(value.artifactSize) ??
    asNumber(value.artifact_size) ??
    asNumber(value.size);
  if (artifactSize !== null) shot.artifactSize = artifactSize;
  const artifactName = asString(value.artifactName) ?? asString(value.artifact_name);
  if (artifactName) shot.artifactName = artifactName;
  const receiptHash = asString(value.receiptHash) ?? asString(value.receipt_hash);
  if (receiptHash) shot.receiptHash = receiptHash;
  return shot;
}

export function parseActionOutcome(value: unknown): ActionOutcome {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "action outcome was not a JSON object");
  }
  const taskId = asString(value.taskId) ?? asString(value.task_id);
  if (!taskId) {
    throw new SavvyBridgeError("invalid_response", "action outcome is missing taskId");
  }
  const state = parsePhase(value.state ?? value.phase, "action outcome");
  const artifacts = Array.isArray(value.artifacts)
    ? value.artifacts.map((item) => parseTaskScreenshot(item, { taskId }))
    : [];
  return {
    taskId,
    state,
    status: asString(value.status) ?? "",
    code: asString(value.code) ?? "",
    reasonCode: asString(value.reasonCode) ?? asString(value.reason_code) ?? "",
    reason: asString(value.reason) ?? "",
    actionHash: asString(value.actionHash) ?? asString(value.action_hash) ?? "",
    actionKind: asString(value.actionKind) ?? asString(value.action_kind) ?? "",
    receiptHash: asString(value.receiptHash) ?? asString(value.receipt_hash),
    event: value.event === undefined || value.event === null
      ? null
      : parseTaskEvent(value.event, { taskId }),
    artifacts,
  };
}

export function parseApprovalTicket(value: unknown): ApprovalTicket {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "approval reply was not a JSON object");
  }
  const approvalId = asString(value.approvalId) ?? asString(value.approval_id);
  if (!approvalId) {
    throw new SavvyBridgeError("invalid_response", "approval reply is missing approvalId");
  }
  const expires = asNumber(value.expiresAt) ?? asNumber(value.expires_at);
  return {
    approvalId,
    actionHash: asString(value.actionHash) ?? asString(value.action_hash) ?? "",
    risk: asString(value.risk) ?? "unknown",
    gateDecision:
      asString(value.gateDecision) ?? asString(value.gate_decision) ?? "",
    expiresAt: expires,
    source: asString(value.source) ?? "",
    event:
      value.event === undefined || value.event === null
        ? null
        : parseTaskEvent(value.event),
  };
}

export function parseInputRequest(value: unknown): InputRequest {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "input request reply was not a JSON object");
  }
  const taskId = asString(value.taskId) ?? asString(value.task_id);
  const requestId = asString(value.requestId) ?? asString(value.request_id);
  if (!taskId || !requestId) {
    throw new SavvyBridgeError(
      "invalid_response",
      "input request reply is missing taskId or requestId",
    );
  }
  const state = parsePhase(value.state ?? value.phase, "input request reply");
  return {
    taskId,
    requestId,
    state,
    status: asString(value.status) ?? state,
  };
}

export function parseCapabilities(value: unknown): SavvyCapabilities {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "capabilities were not a JSON object");
  }
  const engine = asString(value.engine);
  if (!engine) {
    throw new SavvyBridgeError("invalid_response", "capabilities are missing engine");
  }
  const surfacesRaw = Array.isArray(value.surfaces) ? value.surfaces : [];
  const surfaces = surfacesRaw.filter(
    (item): item is SavvyTarget =>
      typeof item === "string" && TARGETS.includes(item as SavvyTarget),
  );
  return {
    engine,
    version: asString(value.version),
    dryRunDefault: value.dryRunDefault === true,
    taskControl: value.taskControl === true,
    approvals: value.approvals === true,
    screenshots: value.screenshots === true,
    surfaces,
  };
}

/** Guard arguments before they reach an argv list or URL path segment. */
export function assertIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new SavvyBridgeError("unsupported", `${label} is required`);
  }
  if (trimmed.includes("\0") || trimmed.includes("\n") || trimmed.includes("\r")) {
    throw new SavvyBridgeError("unsupported", `${label} contains control characters`);
  }
  return trimmed;
}

export function assertText(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SavvyBridgeError("unsupported", `${label} is required`);
  }
  if (value.includes("\0")) {
    throw new SavvyBridgeError("unsupported", `${label} contains a NUL byte`);
  }
  return value;
}
