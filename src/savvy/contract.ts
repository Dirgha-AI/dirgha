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
  data: Uint8Array;
  width: number;
  height: number;
  capturedAt: string | null;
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

export interface SavvyTaskClient {
  health(): Promise<SavvyHealth>;
  capabilities(): Promise<SavvyCapabilities>;
  startTask(input: StartTaskInput): Promise<TaskSnapshot>;
  pause(taskId: string): Promise<TaskSnapshot>;
  stop(taskId: string): Promise<TaskSnapshot>;
  inject(input: InjectInput): Promise<TaskSnapshot>;
  respond(input: RespondInput): Promise<TaskSnapshot>;
  status(taskId: string): Promise<TaskSnapshot>;
  events(taskId: string, options?: { after?: number }): Promise<TaskEvent[]>;
  screenshots(taskId: string): Promise<TaskScreenshot[]>;
}

export type SavvyOperation = keyof SavvyTaskClient;

/** Operations that change machine state and therefore require approval. */
export const MUTATING_SAVVY_OPERATIONS: readonly SavvyOperation[] = [
  "startTask",
  "inject",
  "respond",
];

export type SavvyErrorCode =
  | "engine_unavailable"
  | "invalid_endpoint"
  | "invalid_response"
  | "command_failed"
  | "timeout"
  | "http_error"
  | "not_found"
  | "approval_denied"
  | "approval_required"
  | "unsupported";

export class SavvyBridgeError extends Error {
  readonly code: SavvyErrorCode;
  readonly reason: string;

  constructor(code: SavvyErrorCode, reason: string, options?: { cause?: unknown }) {
    super(reason, options);
    this.name = "SavvyBridgeError";
    this.code = code;
    this.reason = reason;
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

/**
 * Parse an engine task snapshot. Unknown shapes fail closed with a typed
 * error naming the offending field instead of producing a half-filled object.
 */
export function parseTaskSnapshot(value: unknown): TaskSnapshot {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "task snapshot was not a JSON object");
  }
  const taskId = asString(value.taskId);
  if (!taskId) {
    throw new SavvyBridgeError("invalid_response", "task snapshot is missing taskId");
  }
  const phase = asString(value.phase) as TaskPhase | null;
  if (!phase || !TASK_PHASES.includes(phase)) {
    throw new SavvyBridgeError(
      "invalid_response",
      `task snapshot has unknown phase: ${String(value.phase)}`,
    );
  }
  const intent = asString(value.intent) ?? "";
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
    currentStep: asString(value.currentStep),
    detail: asString(value.detail),
    updatedAt: asString(value.updatedAt),
  };
}

export function parseTaskEvent(value: unknown): TaskEvent {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "task event was not a JSON object");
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
  const taskId = asString(value.taskId);
  if (!taskId) {
    throw new SavvyBridgeError("invalid_response", "task event is missing taskId");
  }
  return {
    seq,
    taskId,
    kind,
    level: levelRaw as TaskEventLevel,
    message: asString(value.message) ?? "",
    at: asString(value.at),
    approval,
  };
}

const BASE64_PATTERN = /^[A-Za-z0-9+/_-]*={0,2}$/;

export function parseTaskScreenshot(value: unknown): TaskScreenshot {
  if (!isRecord(value)) {
    throw new SavvyBridgeError("invalid_response", "screenshot was not a JSON object");
  }
  const id = asString(value.id);
  const taskId = asString(value.taskId);
  if (!id || !taskId) {
    throw new SavvyBridgeError("invalid_response", "screenshot is missing id or taskId");
  }
  const mediaType = asString(value.mediaType);
  if (mediaType !== "image/png" && mediaType !== "image/jpeg") {
    throw new SavvyBridgeError(
      "invalid_response",
      `screenshot has unsupported mediaType: ${String(value.mediaType)}`,
    );
  }
  const width = asNumber(value.width);
  const height = asNumber(value.height);
  if (width === null || height === null || width < 0 || height < 0) {
    throw new SavvyBridgeError("invalid_response", "screenshot is missing dimensions");
  }
  const base64 = asString(value.base64);
  if (base64 === null || !BASE64_PATTERN.test(base64)) {
    throw new SavvyBridgeError("invalid_response", "screenshot base64 is missing or malformed");
  }
  return {
    id,
    taskId,
    mediaType,
    data: new Uint8Array(Buffer.from(base64, "base64")),
    width,
    height,
    capturedAt: asString(value.capturedAt),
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
