/**
 * Versioned SIEM event schema, redaction contract and wire formats.
 *
 * Every exported event is a `dirgha.siem.event.v1` envelope: tenant and
 * correlation identifiers, a classification (category/action/outcome/severity),
 * a redacted payload, and an integrity block whose `digest` chains to the
 * previous exported event for the workspace. A receiver can therefore detect
 * a dropped, reordered or edited event without trusting the transport.
 *
 * Redaction is part of the schema, not an afterthought: secret-shaped keys and
 * raw restricted inputs (tool input, prompts, transcripts, command lines,
 * diffs, environment) are replaced with `[redacted]` and named in
 * `redaction.fieldsRedacted` before the payload digest is computed.
 *
 * Wire formats: JSON (`dirgha.siem.batch.v1`), CEF 0 and RFC 5424 syslog.
 */

import { canonicalizeJcs, sha256Hex } from "../lib/crypto.ts";

export const SIEM_EVENT_SCHEMA = "dirgha.siem.event.v1" as const;
export const SIEM_BATCH_SCHEMA = "dirgha.siem.batch.v1" as const;
export const SIEM_REDACTION_POLICY = "dirgha.redaction.v1" as const;
export const SIEM_PRODUCT_VERSION = "2.2.8";

export type SiemCategory = "auth" | "approval" | "policy" | "evidence" | "admin" | "incident" | "other";
export type SiemOutcome = "allow" | "deny" | "success" | "failure" | "info";

export interface SiemCorrelation {
  workspaceId: string;
  actorId?: string;
  actorKind?: string;
  runId?: string;
  approvalId?: string;
  incidentId?: string;
  requestId?: string;
  traceId?: string;
}

export interface SiemIntegrity {
  payloadDigest: string;
  prevDigest: string | null;
  digest: string;
}

export interface SiemEvent {
  schema: typeof SIEM_EVENT_SCHEMA;
  id: string;
  sequence: number;
  workspaceId: string;
  type: string;
  category: SiemCategory;
  action: string;
  outcome: SiemOutcome;
  severity: number;
  occurredAt: string;
  correlation: SiemCorrelation;
  integrity: SiemIntegrity;
  redaction: {
    policy: typeof SIEM_REDACTION_POLICY;
    fieldsRedacted: string[];
  };
  payload: Record<string, unknown>;
}

export interface RawEvent {
  id: string;
  workspaceId: string;
  type: string;
  payloadJson: string;
  createdAt: string;
}

// ── classification ─────────────────────────────────────────────────────────

export interface EventClassification {
  category: SiemCategory;
  action: string;
  outcome: SiemOutcome;
  severity: number;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function classifyEvent(type: string, payload: Record<string, unknown>): EventClassification {
  switch (type) {
    case "approval.requested":
      return { category: "approval", action: "approval.requested", outcome: "info", severity: 3 };
    case "approval.decided": {
      const status = typeof payload.status === "string" ? payload.status : "";
      if (status === "approved") return { category: "approval", action: "approval.approve", outcome: "allow", severity: 5 };
      if (status === "refused") return { category: "approval", action: "approval.deny", outcome: "deny", severity: 6 };
      return { category: "approval", action: "approval.decided", outcome: "info", severity: 4 };
    }
    case "approval.expired":
      return { category: "approval", action: "approval.expire", outcome: "deny", severity: 4 };
    case "approval.cancelled":
      return { category: "approval", action: "approval.cancel", outcome: "info", severity: 2 };
    case "approval.vote_recorded":
      return { category: "approval", action: "approval.vote", outcome: "info", severity: 3 };
    case "approval.applied":
      return { category: "approval", action: "approval.applied", outcome: "success", severity: 4 };
    case "trace.ingested":
      return payload.valid === false
        ? { category: "evidence", action: "trace.tamper_detected", outcome: "deny", severity: 8 }
        : { category: "evidence", action: "trace.ingested", outcome: "success", severity: 3 };
    case "evidence.ingested":
      return { category: "evidence", action: "evidence.ingested", outcome: "success", severity: 3 };
    case "scan.ingested":
      return { category: "evidence", action: "scan.ingested", outcome: "success", severity: 3 };
    case "policy.signed":
      return { category: "policy", action: "policy.signed", outcome: "success", severity: 4 };
    case "auth.lockout.unlocked":
      return { category: "auth", action: "auth.lockout.unlocked", outcome: "allow", severity: 5 };
    case "auth.passkey.login":
      return { category: "auth", action: "auth.passkey.login", outcome: "allow", severity: 3 };
    case "auth.passkey.revoked":
      return { category: "auth", action: "auth.passkey.revoked", outcome: "allow", severity: 4 };
    case "keys.rotated":
      return { category: "admin", action: "keys.rotated", outcome: "success", severity: 5 };
    case "keys.revoked":
      return { category: "admin", action: "keys.revoked", outcome: "success", severity: 5 };
    case "retention.purged":
      return { category: "admin", action: "retention.purged", outcome: "success", severity: 4 };
    case "retention.policy_updated":
      return { category: "admin", action: "retention.policy_updated", outcome: "success", severity: 3 };
    case "retention.legal_hold":
      return { category: "admin", action: "retention.legal_hold", outcome: "success", severity: 5 };
    case "siem.configured":
      return { category: "admin", action: "siem.configured", outcome: "success", severity: 4 };
    case "siem.test":
      return { category: "admin", action: "siem.test", outcome: "info", severity: 2 };
    default:
      return { category: "other", action: type || "unknown", outcome: "info", severity: 2 };
  }
}

// ── redaction ──────────────────────────────────────────────────────────────

const SECRET_KEY =
  /(pass(word|phrase)?|secret|token|authorization|cookie|csrf|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|credential|session[_-]?id|totp|recovery[_-]?code|jwt|bearer)/i;

/**
 * Raw restricted inputs: tool input, prompts, transcripts, command lines,
 * diffs, environment and free-form content never leave the control plane in a
 * SIEM event. The key is kept with `[redacted]` so the receiver can see that
 * the field existed without seeing its value.
 */
const RESTRICTED_KEYS: ReadonlySet<string> = new Set([
  "input",
  "inputJson",
  "input_json",
  "rawInput",
  "raw_input",
  "prompt",
  "prompts",
  "transcript",
  "content",
  "messages",
  "toolInput",
  "tool_input",
  "env",
  "environment",
  "stdout",
  "stderr",
  "command",
  "args",
  "arguments",
  "diff",
  "patch",
  "code",
  "secret",
  "secrets",
]);

const RESTRICTED_KEYS_LOWER: ReadonlySet<string> = new Set([...RESTRICTED_KEYS].map((key) => key.toLowerCase()));

function isRestrictedKey(key: string): boolean {
  return RESTRICTED_KEYS.has(key) || RESTRICTED_KEYS_LOWER.has(key.toLowerCase()) || SECRET_KEY.test(key);
}

const MAX_STRING_LENGTH = 512;
const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 100;

export interface RedactionResult {
  payload: Record<string, unknown>;
  fieldsRedacted: string[];
}

function redactValue(value: unknown, path: string, depth: number, redacted: Set<string>): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) {
      redacted.add(path);
      return `${value.slice(0, MAX_STRING_LENGTH)}…[truncated]`;
    }
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= MAX_DEPTH) {
    redacted.add(path);
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item, index) =>
      redactValue(item, `${path}[${index}]`, depth + 1, redacted),
    );
    if (value.length > MAX_ARRAY_ITEMS) redacted.add(path);
    return items;
  }
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const keys = Object.keys(source).sort();
    for (const key of keys.slice(0, MAX_OBJECT_KEYS)) {
      const childPath = path.length === 0 ? key : `${path}.${key}`;
      if (isRestrictedKey(key)) {
        out[key] = "[redacted]";
        redacted.add(childPath);
        continue;
      }
      out[key] = redactValue(source[key], childPath, depth + 1, redacted);
    }
    if (keys.length > MAX_OBJECT_KEYS) redacted.add(path);
    return out;
  }
  return String(value);
}

/** Redact a raw event payload. Returns a fresh object and the redacted field paths. */
export function redactPayload(payload: unknown): RedactionResult {
  const redacted = new Set<string>();
  const source = recordOf(payload);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    if (isRestrictedKey(key)) {
      out[key] = "[redacted]";
      redacted.add(key);
      continue;
    }
    out[key] = redactValue(source[key], key, 1, redacted);
  }
  return { payload: out, fieldsRedacted: [...redacted].sort() };
}

// ── correlation ────────────────────────────────────────────────────────────

function firstString(payload: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.length > 0 && value.length <= 200 && value !== "[redacted]") return value;
  }
  return undefined;
}

export function correlationOf(workspaceId: string, type: string, payload: Record<string, unknown>): SiemCorrelation {
  const correlation: SiemCorrelation = { workspaceId };
  const actorId = firstString(payload, ["actorUserId", "decidedBy", "createdBy", "requestedBy", "userId", "actor"]);
  if (actorId) correlation.actorId = actorId;
  const actorKind = firstString(payload, ["actorKind", "requesterKind"]);
  if (actorKind) correlation.actorKind = actorKind;
  const runId = firstString(payload, ["runId", "run_id"]);
  if (runId) correlation.runId = runId;
  const approvalId =
    firstString(payload, ["approvalId"]) ?? (type.startsWith("approval.") ? firstString(payload, ["id"]) : undefined);
  if (approvalId) correlation.approvalId = approvalId;
  const incidentId = firstString(payload, ["incidentId", "incident_id"]);
  if (incidentId) correlation.incidentId = incidentId;
  const requestId = firstString(payload, ["requestId", "request_id"]);
  if (requestId) correlation.requestId = requestId;
  const traceId = firstString(payload, ["traceId", "bundleTraceId"]);
  if (traceId) correlation.traceId = traceId;
  return correlation;
}

// ── envelope + integrity chain ─────────────────────────────────────────────

function digestOf(envelope: Omit<SiemEvent, "integrity"> & { integrity: Omit<SiemIntegrity, "digest"> }): string {
  return sha256Hex(canonicalizeJcs(envelope));
}

export interface BuildSiemEventInput {
  event: RawEvent;
  sequence: number;
  prevDigest: string | null;
}

export function buildSiemEvent(input: BuildSiemEventInput): SiemEvent {
  let rawPayload: unknown = {};
  try {
    rawPayload = JSON.parse(input.event.payloadJson) as unknown;
  } catch {
    rawPayload = { unparseable: true };
  }
  const payloadRecord = recordOf(rawPayload);
  const classification = classifyEvent(input.event.type, payloadRecord);
  const { payload, fieldsRedacted } = redactPayload(payloadRecord);
  const payloadDigest = sha256Hex(canonicalizeJcs(payload));
  const base = {
    schema: SIEM_EVENT_SCHEMA,
    id: input.event.id,
    sequence: input.sequence,
    workspaceId: input.event.workspaceId,
    type: input.event.type,
    category: classification.category,
    action: classification.action,
    outcome: classification.outcome,
    severity: classification.severity,
    occurredAt: input.event.createdAt,
    correlation: correlationOf(input.event.workspaceId, input.event.type, payload),
    redaction: { policy: SIEM_REDACTION_POLICY, fieldsRedacted },
    payload,
  } as const;
  const digest = digestOf({ ...base, integrity: { payloadDigest, prevDigest: input.prevDigest } });
  return { ...base, integrity: { payloadDigest, prevDigest: input.prevDigest, digest } };
}

/** Recompute the digest of one event (ignoring its stored `digest`). */
export function computeEventDigest(event: SiemEvent): string {
  const { digest: _digest, ...integrity } = event.integrity;
  const { integrity: _integrity, ...rest } = event;
  return digestOf({ ...rest, integrity });
}

export interface ChainVerification {
  valid: boolean;
  reason?: string;
  checked: number;
}

/** Verify a sequence of events: each digest matches and each links to the previous. */
export function verifySiemChain(events: SiemEvent[]): ChainVerification {
  let prev: string | null = null;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index] as SiemEvent;
    if (event.integrity.prevDigest !== prev) {
      return { valid: false, reason: `prev_digest_mismatch_at_${index}`, checked: index };
    }
    if (computeEventDigest(event) !== event.integrity.digest) {
      return { valid: false, reason: `digest_mismatch_at_${index}`, checked: index };
    }
    prev = event.integrity.digest;
  }
  return { valid: true, checked: events.length };
}

// ── CEF ────────────────────────────────────────────────────────────────────

function cefHeader(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

function cefExtension(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/=/g, "\\=").replace(/[\r\n]+/g, " ");
}

function extensionValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * Format one event as a CEF 0 message:
 * `CEF:0|Dirgha|ControlPlane|<version>|<action>|<type>|<severity>|<extensions>`.
 */
export function formatCef(event: SiemEvent): string {
  const correlationId =
    event.correlation.approvalId ??
    event.correlation.runId ??
    event.correlation.traceId ??
    event.correlation.incidentId ??
    event.correlation.requestId ??
    "";
  const extensions: Array<[string, string]> = [
    ["rt", String(Date.parse(event.occurredAt) || 0)],
    ["suser", event.correlation.actorId ?? ""],
    ["cs1Label", "WorkspaceId"],
    ["cs1", event.workspaceId],
    ["cs2Label", "EventId"],
    ["cs2", event.id],
    ["cs3Label", "CorrelationId"],
    ["cs3", correlationId],
    ["cs4Label", "IntegrityDigest"],
    ["cs4", event.integrity.digest],
    ["cs5Label", "Outcome"],
    ["cs5", event.outcome],
    ["cs6Label", "Category"],
    ["cs6", event.category],
    ["cs7Label", "Sequence"],
    ["cs7", String(event.sequence)],
    ["msg", `${event.action} ${event.outcome}`],
  ];
  const ext = extensions
    .filter(([, value]) => value !== "")
    .map(([key, value]) => `${key}=${cefExtension(value)}`)
    .join(" ");
  return `CEF:0|Dirgha|ControlPlane|${cefHeader(SIEM_PRODUCT_VERSION)}|${cefHeader(event.action)}|${cefHeader(event.type)}|${event.severity}|${ext}`;
}

// ── syslog (RFC 5424) ──────────────────────────────────────────────────────

/** RFC 5424 severity: 6 informational, 4 warning, 3 error, 2 critical. */
function syslogSeverity(event: SiemEvent): number {
  if (event.severity >= 8) return 2;
  if (event.severity >= 6) return 3;
  if (event.severity >= 4) return 4;
  return 6;
}

/** RFC 5424 SD-PARAM value escaping: `\`, `"` and `]` must be backslash-escaped. */
function sdParamValue(value: string): string {
  return value
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\]/g, "\\]");
}

/** Format one event as an RFC 5424 syslog message (facility 13 = log audit, PRI 104-110). */
export function formatSyslogRfc5424(
  event: SiemEvent,
  options: { hostname?: string; appName?: string; format: "json" | "cef"; now?: Date } = { format: "json" },
): string {
  const severity = syslogSeverity(event);
  const pri = 13 * 8 + severity;
  const timestamp = (options.now ?? new Date()).toISOString();
  const hostname = (options.hostname ?? "dirgha-control-plane").replace(/[^\x21-\x7e]/g, "_").slice(0, 255);
  const appName = (options.appName ?? "dirgha-cp").replace(/[^\x21-\x7e]/g, "_").slice(0, 48);
  const message = options.format === "cef" ? formatCef(event) : JSON.stringify(event);
  const structuredData = `[dirgha@32473 workspace="${sdParamValue(event.workspaceId)}" eventId="${sdParamValue(event.id)}" action="${sdParamValue(event.action)}"]`;
  return `<${pri}>1 ${timestamp} ${hostname} ${appName} - ${event.id} ${structuredData} ${message}`;
}

/** RFC 6587 octet-counting frame for TCP/TLS syslog: `<byte-length> <message>`. */
export function frameOctetCounting(message: string): Buffer {
  const body = Buffer.from(message, "utf8");
  return Buffer.concat([Buffer.from(`${body.length} `, "utf8"), body]);
}

// ── batch payloads ─────────────────────────────────────────────────────────

export interface FormattedBatch {
  body: string;
  contentType: string;
}

export function formatBatch(events: SiemEvent[], format: "json" | "cef", workspaceId: string): FormattedBatch {
  if (format === "cef") {
    return {
      body: events.map(formatCef).join("\n") + (events.length > 0 ? "\n" : ""),
      contentType: "text/plain; charset=utf-8",
    };
  }
  return {
    body: JSON.stringify({
      schema: SIEM_BATCH_SCHEMA,
      workspaceId,
      count: events.length,
      events,
    }),
    contentType: "application/json; charset=utf-8",
  };
}
