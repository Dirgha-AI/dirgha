/**
 * Deterministic log/alert ingestion.
 *
 * Accepts JSON log lines (or a top-level JSON array), plain text log lines,
 * and JS/Python stack traces. Timestamps and levels are parsed from the raw
 * input first; every retained string is then redacted before it can reach
 * grouping, reports, proposals, or audit records.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { redactText, redactValue, redactedSample, truncate } from "./redact.js";
import type {
  IngestStats,
  ParseResult,
  ParsedEvent,
  RedactionCounts,
  Severity,
  UnparseableLine,
} from "./types.js";

export const SEVERITIES: readonly Severity[] = [
  "critical",
  "error",
  "warning",
  "info",
  "debug",
];

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 5,
  error: 4,
  warning: 3,
  info: 2,
  debug: 1,
};

export function severityRank(severity: Severity): number {
  return SEVERITY_RANK[severity];
}

export function normalizeLevel(raw: unknown): Severity | undefined {
  if (typeof raw === "number") {
    // Common numeric syslog/severity mappings: 0-3 critical/error, 4 warning,
    // 5-6 info, 7 debug. Higher numeric "level" values are treated as info.
    if (raw <= 2) return "critical";
    if (raw === 3) return "error";
    if (raw === 4) return "warning";
    if (raw <= 6) return "info";
    if (raw === 7) return "debug";
    return undefined;
  }
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  if (["fatal", "critical", "crit", "emerg", "emergency", "panic", "alert"].includes(value)) {
    return "critical";
  }
  if (["error", "err", "severe"].includes(value)) return "error";
  if (["warn", "warning"].includes(value)) return "warning";
  if (["info", "information", "notice", "log"].includes(value)) return "info";
  if (["debug", "trace", "verbose"].includes(value)) return "debug";
  return undefined;
}

export function inferSeverity(
  message: string,
  explicit?: Severity,
  hasStack = false,
): Severity {
  if (explicit) return explicit;
  const lower = message.toLowerCase();
  if (/\b(fatal|panic|out of memory|oom|segfault|kernel panic|systemd\[1\]: failed)\b/.test(lower)) {
    return "critical";
  }
  if (
    hasStack ||
    /\b(error|exception|typeerror|rangeerror|referenceerror|keyerror|valueerror|failed|failure|timeout|timed out|refused|unhandled|crash)\b/.test(
      lower,
    )
  ) {
    return "error";
  }
  if (/\b(warn|warning|deprecated|retry|retrying|slow|degraded)\b/.test(lower)) {
    return "warning";
  }
  if (/\b(debug|trace)\b/.test(lower)) return "debug";
  return "info";
}

export function normalizeTimestamp(value: unknown): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    // Heuristic: >= 1e11 is epoch milliseconds, otherwise epoch seconds.
    const ms = Math.abs(value) >= 1e11 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!raw) return undefined;
  if (/^\d{10,13}$/.test(raw)) {
    return normalizeTimestamp(Number(raw));
  }
  const m =
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      raw,
    );
  if (!m) return undefined;
  const date = m[1];
  const time = m[2] ?? "00:00:00";
  let offset = m[3] ?? "Z";
  if (offset !== "Z" && !offset.includes(":")) {
    offset = `${offset.slice(0, 3)}:${offset.slice(3)}`;
  }
  const d = new Date(`${date}T${time}${offset}`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function mergeCounts(into: RedactionCounts, from: RedactionCounts): void {
  for (const key of Object.keys(from) as Array<keyof RedactionCounts>) {
    const value = from[key];
    if (value) into[key] = (into[key] ?? 0) + value;
  }
}

const ERROR_TYPE_RE =
  /^(?:Uncaught\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:Error|Exception|Interrupt|Exit))(?::\s*(.*))?$/;

export function extractErrorType(message: string): string | undefined {
  const trimmed = message.trim();
  const m = ERROR_TYPE_RE.exec(trimmed);
  if (m) return m[1];
  const leading = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*):\s/.exec(trimmed);
  if (leading && /(?:Error|Exception)$/.test(leading[1])) return leading[1];
  return undefined;
}

function isJsErrorHeader(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  const m = ERROR_TYPE_RE.exec(trimmed);
  if (!m) return false;
  // Avoid treating ordinary "Warning:" prose as a stack header unless it has
  // a JS/Python exception suffix.
  return /(?:Error|Exception|Interrupt|Exit)$/.test(m[1]);
}

function isPythonExceptionLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || /^\s/.test(line)) return false;
  if (/^Traceback \(most recent call last\):$/.test(trimmed)) return false;
  if (/^During handling of the above exception/.test(trimmed)) return false;
  if (/^The above exception was the direct cause/.test(trimmed)) return false;
  return /^[A-Za-z_][\w.]*(?:Error|Exception|Interrupt|Exit|Warning)?:\s?/.test(trimmed) ||
    isJsErrorHeader(trimmed);
}

function extractStackFrames(stack: string): Array<{ file: string; fn: string }> {
  const frames: Array<{ file: string; fn: string }> = [];
  for (const rawLine of stack.split("\n")) {
    const line = rawLine.trim();
    const js =
      /^at\s+(?:(.*?)\s+\()?([^\s()]+?):(\d+):(\d+)\)?$/.exec(line) ??
      /^at\s+(.*?)\s+\(?(.+?):(\d+):(\d+)\)?$/.exec(line);
    if (js) {
      const fn = (js[1] ?? "<anonymous>").replace(/^async\s+/, "").trim();
      const file = js[2].replace(/^file:\/\//, "");
      frames.push({ file, fn });
      continue;
    }
    const py = /^File "([^"]+)", line (\d+), in (.+)$/.exec(line);
    if (py) {
      frames.push({ file: py[1], fn: py[3].trim() });
    }
  }
  return frames;
}

/** Pick the most application-relevant stack frame (skip runtime internals). */
export function rootStackFrame(
  stack: string,
): { file: string; fn: string } | undefined {
  const frames = extractStackFrames(stack);
  if (frames.length === 0) return undefined;
  const isInternal = (file: string): boolean =>
    file.startsWith("node:") ||
    file.startsWith("internal/") ||
    file.includes("/node_modules/") ||
    file.includes("\\node_modules\\") ||
    file.startsWith("<anonymous>") ||
    file === "native" ||
    /^(?:node:|internal)/.test(file);
  return frames.find((f) => !isInternal(f.file)) ?? frames[0];
}

export function parsePlainPrefix(raw: string): {
  timestamp?: string;
  level?: Severity;
  rest: string;
} {
  let rest = raw.trim();
  let timestamp: string | undefined;
  const tsMatch =
    /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s*/.exec(
      rest,
    );
  if (tsMatch) {
    timestamp = normalizeTimestamp(tsMatch[1]);
    rest = rest.slice(tsMatch[0].length);
  }
  let level: Severity | undefined;
  const lvlMatch =
    /^(?:\[)?(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL|EMERG(?:ENCY)?)(?:\])?[\s:|-]+/i.exec(
      rest,
    );
  if (lvlMatch) {
    level = normalizeLevel(lvlMatch[1]);
    rest = rest.slice(lvlMatch[0].length);
  }
  return { timestamp, level, rest: rest.trim() };
}

function stringField(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

const CONSUMED_JSON_KEYS = new Set([
  "timestamp",
  "ts",
  "time",
  "@timestamp",
  "date",
  "datetime",
  "level",
  "severity",
  "lvl",
  "loglevel",
  "message",
  "msg",
  "event",
  "summary",
  "stack",
  "stack_trace",
  "stackTrace",
  "trace",
  "error",
  "err",
  "exception",
  "service",
  "service_name",
  "serviceName",
  "app",
  "logger",
  "component",
  "module",
  "context",
  "log",
]);

function parseJsonObject(
  obj: Record<string, unknown>,
  index: number,
): ParsedEvent | undefined {
  const redactions: RedactionCounts = {};

  const rawTs =
    obj.timestamp ?? obj.ts ?? obj.time ?? obj["@timestamp"] ?? obj.date ?? obj.datetime;
  const timestamp = normalizeTimestamp(rawTs);

  const logObj =
    typeof obj.log === "object" && obj.log !== null && !Array.isArray(obj.log)
      ? (obj.log as Record<string, unknown>)
      : undefined;
  const rawLevel =
    obj.level ?? obj.severity ?? obj.lvl ?? obj.loglevel ?? logObj?.level ?? logObj?.severity;
  const level = normalizeLevel(rawLevel);

  const errorObj =
    typeof obj.error === "object" && obj.error !== null && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : undefined;
  const errObj =
    typeof obj.err === "object" && obj.err !== null && !Array.isArray(obj.err)
      ? (obj.err as Record<string, unknown>)
      : undefined;
  const exceptionObj =
    typeof obj.exception === "object" &&
    obj.exception !== null &&
    !Array.isArray(obj.exception)
      ? (obj.exception as Record<string, unknown>)
      : undefined;

  const rawMessage =
    stringField(obj.message) ??
    stringField(obj.msg) ??
    stringField(obj.event) ??
    stringField(obj.summary) ??
    stringField(errorObj?.message) ??
    stringField(errObj?.message) ??
    stringField(exceptionObj?.message) ??
    stringField(obj.error) ??
    stringField(obj.err) ??
    JSON.stringify(obj);

  const rawStack =
    stringField(obj.stack) ??
    stringField(obj.stack_trace) ??
    stringField(obj.stackTrace) ??
    stringField(obj.trace) ??
    stringField(errorObj?.stack) ??
    stringField(errObj?.stack) ??
    stringField(exceptionObj?.stack);
  const stackRes = rawStack ? redactText(rawStack) : undefined;
  if (stackRes) mergeCounts(redactions, stackRes.counts);

  const msgRes = redactText(rawMessage);
  mergeCounts(redactions, msgRes.counts);

  const rawErrorType =
    stringField(errorObj?.name) ??
    stringField(errObj?.name) ??
    stringField(exceptionObj?.type) ??
    stringField(exceptionObj?.name) ??
    extractErrorType(msgRes.text);

  const rawSource =
    stringField(obj.service) ??
    stringField(obj.service_name) ??
    stringField(obj.serviceName) ??
    stringField(obj.app) ??
    stringField(obj.logger) ??
    stringField(obj.component) ??
    stringField(obj.module) ??
    stringField(obj.context);
  const sourceRes = rawSource ? redactText(rawSource) : undefined;
  if (sourceRes) mergeCounts(redactions, sourceRes.counts);

  // Keep primitive extra fields, sorted for deterministic output.
  const rawFields: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(obj).sort()) {
    if (CONSUMED_JSON_KEYS.has(key)) continue;
    const value = obj[key];
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      rawFields[key] = value;
    }
  }
  const fieldRes = redactValue(rawFields);
  const fields =
    Object.keys(rawFields).length > 0
      ? (fieldRes.value as Record<string, string | number | boolean>)
      : undefined;
  mergeCounts(redactions, fieldRes.counts);

  const errorTypeRes = rawErrorType ? redactText(rawErrorType) : undefined;
  if (errorTypeRes) mergeCounts(redactions, errorTypeRes.counts);

  const message = msgRes.text.trim();
  if (!message && !stackRes) return undefined;

  const hasStack = Boolean(stackRes && stackRes.text.trim());
  const severity = inferSeverity(message, level, hasStack);

  const event: ParsedEvent = {
    index,
    severity,
    message: message || "(empty message)",
    redactions,
  };
  if (timestamp) event.timestamp = timestamp;
  if (level) event.level = level;
  if (stackRes && stackRes.text.trim()) event.stack = stackRes.text;
  if (errorTypeRes?.text) event.errorType = errorTypeRes.text;
  if (sourceRes?.text) event.source = sourceRes.text;
  if (fields) event.fields = fields;
  return event;
}

function isControlHeavy(line: string): boolean {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(line);
}

export function parseLogText(text: string): ParseResult {
  const events: ParsedEvent[] = [];
  const unparseable: UnparseableLine[] = [];
  const stats: IngestStats = {
    lines: 0,
    parsedEvents: 0,
    jsonLines: 0,
    plainLines: 0,
    stackEvents: 0,
    unparseable: 0,
  };

  const rawLines = text.split(/\r?\n/);
  stats.lines = rawLines.length;

  // Top-level JSON array: ingest each object element.
  const trimmedAll = text.trim();
  if (trimmedAll.startsWith("[") && trimmedAll.endsWith("]")) {
    try {
      const parsed: unknown = JSON.parse(trimmedAll);
      if (Array.isArray(parsed)) {
        for (let i = 0; i < parsed.length; i++) {
          const item = parsed[i];
          if (typeof item !== "object" || item === null || Array.isArray(item)) {
            unparseable.push({
              line: i + 1,
              reason: "json_array_item_not_object",
              sample: redactedSample(JSON.stringify(item) ?? String(item)),
            });
            continue;
          }
          const ev = parseJsonObject(item as Record<string, unknown>, events.length);
          if (ev) {
            events.push(ev);
            stats.jsonLines++;
          } else {
            unparseable.push({
              line: i + 1,
              reason: "json_missing_message",
              sample: redactedSample(JSON.stringify(item)),
            });
          }
        }
        stats.parsedEvents = events.length;
        stats.stackEvents = events.filter((e) => e.stack).length;
        stats.unparseable = unparseable.length;
        return { events, unparseable, stats };
      }
    } catch {
      // Fall through to line-based parsing so a malformed array still yields
      // honest per-line diagnostics instead of an opaque failure.
    }
  }

  let i = 0;
  while (i < rawLines.length) {
    const raw = rawLines[i];
    const lineNo = i + 1;
    if (!raw.trim()) {
      i++;
      continue;
    }

    if (isControlHeavy(raw)) {
      unparseable.push({
        line: lineNo,
        reason: "binary_or_control_chars",
        sample: redactedSample(raw),
      });
      i++;
      continue;
    }

    const trimmed = raw.trim();

    // JSON object line.
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const ev = parseJsonObject(parsed as Record<string, unknown>, events.length);
          if (ev) {
            events.push(ev);
            stats.jsonLines++;
          } else {
            unparseable.push({
              line: lineNo,
              reason: "json_missing_message",
              sample: redactedSample(trimmed),
            });
          }
        } else {
          unparseable.push({
            line: lineNo,
            reason: "json_not_object",
            sample: redactedSample(trimmed),
          });
        }
      } catch {
        unparseable.push({
          line: lineNo,
          reason: "invalid_json",
          sample: redactedSample(trimmed),
        });
      }
      i++;
      continue;
    }

    const prefix = parsePlainPrefix(raw);
    const rest = prefix.rest;

    // Python traceback block.
    if (rest === "Traceback (most recent call last):") {
      const block: string[] = [rest];
      let j = i + 1;
      let finalLine = "";
      while (j < rawLines.length) {
        const nextRaw = rawLines[j];
        const next = nextRaw.trim();
        if (!next) break;
        if (isControlHeavy(nextRaw)) break;
        if (/^\s+/.test(nextRaw)) {
          block.push(nextRaw);
          j++;
          continue;
        }
        if (
          /^(?:During handling of the above exception|The above exception was the direct cause)/.test(
            next,
          )
        ) {
          block.push(nextRaw);
          j++;
          continue;
        }
        if (isPythonExceptionLine(nextRaw)) {
          block.push(nextRaw);
          finalLine = next;
          j++;
          break;
        }
        break;
      }
      const headerOrFinal = finalLine || rest;
      const msgRes = redactText(headerOrFinal);
      const stackRes = redactText(block.join("\n"));
      const redactions: RedactionCounts = {};
      mergeCounts(redactions, msgRes.counts);
      mergeCounts(redactions, stackRes.counts);
      const errorType = extractErrorType(msgRes.text);
      const severity = inferSeverity(msgRes.text, prefix.level, true);
      const event: ParsedEvent = {
        index: events.length,
        severity,
        message: msgRes.text,
        stack: stackRes.text,
        redactions,
      };
      if (prefix.timestamp) event.timestamp = prefix.timestamp;
      if (prefix.level) event.level = prefix.level;
      if (errorType) event.errorType = errorType;
      events.push(event);
      stats.plainLines++;
      stats.stackEvents++;
      i = j;
      continue;
    }

    // JS-style error header (optionally after a plain timestamp/level prefix).
    if (isJsErrorHeader(rest)) {
      const headerRes = redactText(rest);
      const stackLines: string[] = [rest];
      let j = i + 1;
      while (j < rawLines.length) {
        const nextRaw = rawLines[j];
        const nextTrim = nextRaw.trim();
        if (!nextTrim) break;
        if (/^\s+at\s+/.test(nextRaw) || /^\s*at\s+/.test(nextRaw)) {
          stackLines.push(nextRaw);
          j++;
          continue;
        }
        if (/^\s*(?:\.\.\.|Caused by:)/.test(nextRaw)) {
          stackLines.push(nextRaw);
          j++;
          continue;
        }
        break;
      }
      const stackRes = redactText(stackLines.join("\n"));
      const redactions: RedactionCounts = {};
      mergeCounts(redactions, headerRes.counts);
      mergeCounts(redactions, stackRes.counts);
      const errorType = extractErrorType(headerRes.text);
      const severity = inferSeverity(headerRes.text, prefix.level, true);
      const event: ParsedEvent = {
        index: events.length,
        severity,
        message: headerRes.text,
        stack: stackRes.text,
        redactions,
      };
      if (prefix.timestamp) event.timestamp = prefix.timestamp;
      if (prefix.level) event.level = prefix.level;
      if (errorType) event.errorType = errorType;
      events.push(event);
      stats.plainLines++;
      stats.stackEvents++;
      i = j;
      continue;
    }

    // Plain log line.
    const msgRes = redactText(rest);
    const redactions: RedactionCounts = {};
    mergeCounts(redactions, msgRes.counts);
    if (!msgRes.text.trim()) {
      unparseable.push({
        line: lineNo,
        reason: "empty_message_after_prefix",
        sample: redactedSample(trimmed),
      });
      i++;
      continue;
    }
    const severity = inferSeverity(msgRes.text, prefix.level, false);
    const event: ParsedEvent = {
      index: events.length,
      severity,
      message: msgRes.text,
      redactions,
    };
    if (prefix.timestamp) event.timestamp = prefix.timestamp;
    if (prefix.level) event.level = prefix.level;
    const errorType = extractErrorType(msgRes.text);
    if (errorType) event.errorType = errorType;
    events.push(event);
    stats.plainLines++;
    i++;
  }

  stats.parsedEvents = events.length;
  stats.stackEvents = events.filter((e) => e.stack).length;
  stats.unparseable = unparseable.length;
  return { events, unparseable, stats };
}

export function redactedExcerpt(text: string, max = 240): string {
  return truncate(redactText(text).text, max);
}
