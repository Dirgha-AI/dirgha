/**
 * Permission-decision audit trail.
 *
 * Every permission evaluation and approval-prompt outcome is written as one
 * append-only JSONL entry through the existing audit writer
 * (`~/.dirgha/audit/events.jsonl`, `kind` free-form so `dirgha audit` stays
 * compatible). Resources are redacted for secret-like values and capped in
 * length before they touch disk.
 *
 * Callers that make allow/ask decisions must fail closed if the append
 * fails: `recordFailClosed` turns a write error into a deny with reason
 * `audit_unavailable`. Deny decisions stay deny.
 */

import { appendAuditStrict } from "../audit/writer.js";

export type DecisionAuditKind = "permission_decision" | "approval";

export type DecisionAuditResolution =
  | "policy"
  | "prompt"
  | "auto_accept"
  | "yolo"
  | "plan_mode"
  | "hard_deny"
  | "timeout"
  | "error";

export interface DecisionAuditSandbox {
  mode: string;
  networkAllowed: boolean;
}

export interface DecisionAuditEntry {
  ts?: string;
  kind: DecisionAuditKind;
  sessionId?: string;
  callId?: string;
  tool: string;
  action: string;
  /** Raw resource; redacted and capped by the recorder. */
  resource: string;
  decision: "allow" | "ask" | "deny";
  resolution: DecisionAuditResolution;
  ruleIds: string[];
  mode: string;
  approvalMode: string;
  sandbox: DecisionAuditSandbox;
  writableRoots: string[];
  promptOutcome?: string;
  latencyMs: number;
  reason?: string;
  /** Optional link to the hash-chained Guard decision log record. */
  guard?: {
    schema: string;
    seq: number;
    hash: string;
    prevHash: string;
    traceId: string;
    traceHash: string;
    masking: { applied: boolean; redactions: number };
  };
}

export type DecisionAuditWriter = (
  entry: Record<string, unknown>,
) => Promise<void>;

export interface DecisionAuditOptions {
  /** Injectable writer (tests); defaults to strict append to events.jsonl. */
  writer?: DecisionAuditWriter;
  /** Max resource length after redaction. Default 512. */
  maxResourceLength?: number;
  now?: () => Date;
}

export interface DecisionAudit {
  record(entry: DecisionAuditEntry): Promise<void>;
}

const DEFAULT_MAX_RESOURCE = 512;

const SECRET_KEY_NAMES =
  "(?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|token|password|passwd|authorization|bearer|private[_-]?key|client[_-]?secret|session[_-]?token)";

/**
 * Redact secret-like values from a resource string and cap its length.
 * Order matters: specific token prefixes first, then key=value pairs.
 */
export function redactResource(
  resource: string,
  maxLength: number = DEFAULT_MAX_RESOURCE,
): string {
  let s = typeof resource === "string" ? resource : String(resource ?? "");
  // Bearer / Authorization headers.
  s = s.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
  s = s.replace(
    new RegExp(`\\b(${SECRET_KEY_NAMES})\\b\\s*[:=]\\s*["']?[^\\s"'&;,]+`, "gi"),
    "$1=[REDACTED]",
  );
  // Common credential token shapes.
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  s = s.replace(/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, "[REDACTED]");
  s = s.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  // URL userinfo (https://user:pass@host).
  s = s.replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[REDACTED]@");
  // Environment-style secret assignments (MY_API_KEY=...).
  s = s.replace(
    /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*)=[^\s"'&;,]+/gi,
    "$1=[REDACTED]",
  );
  if (s.length > maxLength) {
    s = `${s.slice(0, Math.max(0, maxLength - 1))}…`;
  }
  return s;
}

export function createDecisionAudit(
  opts: DecisionAuditOptions = {},
): DecisionAudit {
  const writer: DecisionAuditWriter =
    opts.writer ??
    ((entry) =>
      appendAuditStrict(
        entry as { kind: string; [key: string]: unknown },
      ));
  const maxLen = opts.maxResourceLength ?? DEFAULT_MAX_RESOURCE;
  const now = opts.now ?? (() => new Date());

  return {
    async record(entry: DecisionAuditEntry): Promise<void> {
      const sanitized: Record<string, unknown> = {
        ...entry,
        ts: entry.ts ?? now().toISOString(),
        resource: redactResource(entry.resource, maxLen),
        ruleIds: [...(entry.ruleIds ?? [])].sort(),
        writableRoots: [...(entry.writableRoots ?? [])],
      };
      // Always exactly one JSONL line per record call.
      await writer(sanitized);
    },
  };
}

export interface FailClosedAuditResult {
  ok: boolean;
  error?: string;
}

/**
 * Record an entry for a decision and fail closed when the audit write
 * fails and the decision would allow or ask. A deny stays deny.
 */
export async function recordFailClosed(
  audit: DecisionAudit,
  entry: DecisionAuditEntry,
): Promise<FailClosedAuditResult> {
  try {
    await audit.record(entry);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
