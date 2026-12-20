/**
 * Root-cause grouping, dedupe bursts, and deterministic triage reports.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { parseLogText, rootStackFrame, severityRank, SEVERITIES } from "./ingest.js";
import { redactText, truncate } from "./redact.js";
import type {
  Burst,
  ParsedEvent,
  RootCauseGroup,
  Severity,
  TriageReport,
} from "./types.js";

export const DEFAULT_BURST_WINDOW_MS = 60_000;

export interface TriageOptions {
  /** Optional source label (file path/stream name). Redacted before output. */
  source?: string | null;
  /** Identical root causes within this window collapse into one burst. */
  burstWindowMs?: number;
}

/**
 * Normalize a redacted message for grouping. Variable values (numbers, hex,
 * timestamps) collapse to stable tokens while error types and quoted property
 * names are preserved so distinct root causes do not collide.
 */
export function normalizeMessage(message: string): string {
  let out = message.replace(/\s+/g, " ").trim();
  out = out.replace(
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
    "<ts>",
  );
  out = out.replace(/\b0x[0-9a-fA-F]+\b/g, "<hex>");
  out = out.replace(/\b[0-9a-fA-F]{12,}\b/g, "<hex>");
  out = out.replace(/\b\d+(?:\.\d+)?(?![0-9.])/g, "<n>");
  return out;
}

function normalizeFrameFile(file: string): string {
  const cleaned = file.replace(/\\/g, "/").replace(/^file:\/\//, "").replace(/[?#].*$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  const srcIdx = parts.lastIndexOf("src");
  if (srcIdx >= 0) return parts.slice(srcIdx).join("/").toLowerCase();
  const appIdx = parts.lastIndexOf("app");
  if (appIdx >= 0) return parts.slice(appIdx).join("/").toLowerCase();
  return parts.slice(-2).join("/").toLowerCase();
}

export interface RootCauseKey {
  errorType: string;
  normalizedMessage: string;
  frame: string;
  fingerprint: string;
  rootCause: string;
}

export function rootCauseKey(event: ParsedEvent): RootCauseKey {
  const normalizedMessage = normalizeMessage(event.message);
  const frame = event.stack ? rootStackFrame(event.stack) : undefined;
  const frameKey = frame ? `${normalizeFrameFile(frame.file)}:${frame.fn.toLowerCase()}` : "-";
  const errorType = (event.errorType ?? "").toLowerCase();
  const material = `${errorType}|${normalizedMessage.toLowerCase()}|${frameKey}`;
  const fingerprint = createHash("sha256").update(material).digest("hex").slice(0, 16);
  const rootCause = truncate(normalizedMessage, 200);
  return { errorType, normalizedMessage, frame: frameKey, fingerprint, rootCause };
}

function buildBursts(events: ParsedEvent[], windowMs: number): Burst[] {
  const allTimed = events.every((e) => typeof e.timestamp === "string");
  const ordered = allTimed
    ? [...events].sort((a, b) => {
        const ta = a.timestamp ?? "";
        const tb = b.timestamp ?? "";
        return ta < tb ? -1 : ta > tb ? 1 : a.index - b.index;
      })
    : [...events].sort((a, b) => a.index - b.index);

  const bursts: Burst[] = [];
  let current: { count: number; first: string | null; last: string | null; lastMs: number | null } | null =
    null;

  for (const event of ordered) {
    const ts = event.timestamp ?? null;
    const ms = ts ? Date.parse(ts) : Number.NaN;
    if (
      current &&
      ts !== null &&
      current.lastMs !== null &&
      Number.isFinite(ms) &&
      ms >= current.lastMs &&
      ms - current.lastMs <= windowMs
    ) {
      current.count++;
      current.last = ts;
      current.lastMs = ms;
      continue;
    }
    if (current) {
      bursts.push({
        count: current.count,
        firstSeen: current.first,
        lastSeen: current.last,
      });
    }
    current = {
      count: 1,
      first: ts,
      last: ts,
      lastMs: Number.isFinite(ms) ? ms : null,
    };
  }
  if (current) {
    bursts.push({
      count: current.count,
      firstSeen: current.first,
      lastSeen: current.last,
    });
  }
  return bursts;
}

function buildGroup(
  fingerprint: string,
  events: ParsedEvent[],
  windowMs: number,
): RootCauseGroup {
  const key = rootCauseKey(events[0]);
  const severity = events.reduce<Severity>(
    (best, e) => (severityRank(e.severity) > severityRank(best) ? e.severity : best),
    "debug",
  );
  const bursts = buildBursts(events, windowMs);
  const timed = events
    .map((e) => e.timestamp)
    .filter((t): t is string => typeof t === "string")
    .sort();
  const firstSeen = timed.length > 0 ? timed[0] : null;
  const lastSeen = timed.length > 0 ? timed[timed.length - 1] : null;
  const sources = Array.from(
    new Set(
      events
        .map((e) => e.source)
        .filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  ).sort();

  const group: RootCauseGroup = {
    fingerprint,
    rootCause: key.rootCause,
    errorType: events.find((e) => e.errorType)?.errorType ?? null,
    severity,
    occurrenceCount: events.length,
    burstCount: bursts.length,
    suppressedDuplicates: events.length - bursts.length,
    firstSeen,
    lastSeen,
    bursts,
    sampleMessage: truncate(events[0].message, 300),
    sources,
  };
  const stackEvent = events.find((e) => e.stack);
  if (stackEvent?.stack) group.stackExcerpt = truncate(stackEvent.stack, 600);
  return group;
}

export function triageLogs(text: string, options: TriageOptions = {}): TriageReport {
  const windowMs = Math.max(1, Math.floor(options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS));
  const parsed = parseLogText(text);
  const groupsByFp = new Map<string, ParsedEvent[]>();
  for (const event of parsed.events) {
    const fp = rootCauseKey(event).fingerprint;
    const list = groupsByFp.get(fp);
    if (list) list.push(event);
    else groupsByFp.set(fp, [event]);
  }

  const groups = Array.from(groupsByFp.entries())
    .map(([fp, events]) => buildGroup(fp, events, windowMs))
    .sort((a, b) => {
      const rank = severityRank(b.severity) - severityRank(a.severity);
      if (rank !== 0) return rank;
      if (b.occurrenceCount !== a.occurrenceCount) {
        return b.occurrenceCount - a.occurrenceCount;
      }
      return a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0;
    });

  const bySeverity = Object.fromEntries(
    SEVERITIES.map((s) => [s, 0]),
  ) as Record<Severity, number>;
  for (const group of groups) {
    bySeverity[group.severity] += group.occurrenceCount;
  }

  const totalOccurrences = parsed.events.length;
  const totalBursts = groups.reduce((sum, g) => sum + g.burstCount, 0);
  const status: TriageReport["status"] =
    parsed.events.length > 0
      ? "ok"
      : parsed.unparseable.length > 0
        ? "no_parseable_events"
        : "empty";

  const warnings: string[] = [];
  if (parsed.unparseable.length > 0) {
    warnings.push(
      `${parsed.unparseable.length} unparseable line(s) were not classified; samples are redacted.`,
    );
  }
  if (status === "no_parseable_events") {
    warnings.push("no parseable log events found; nothing was diagnosed.");
  } else if (status === "empty") {
    warnings.push("input contained no log lines.");
  }

  const source = options.source
    ? redactText(String(options.source)).text
    : null;

  return {
    schemaVersion: 1,
    kind: "dirgha.monitor.triage.v1",
    input: {
      source,
      lines: parsed.stats.lines,
      parsedEvents: parsed.stats.parsedEvents,
      unparseable: parsed.stats.unparseable,
      jsonLines: parsed.stats.jsonLines,
      plainLines: parsed.stats.plainLines,
      stackEvents: parsed.stats.stackEvents,
    },
    burstWindowMs: windowMs,
    status,
    summary: {
      groups: groups.length,
      occurrences: totalOccurrences,
      bursts: totalBursts,
      suppressedDuplicates: totalOccurrences - totalBursts,
      bySeverity,
    },
    groups,
    unparseable: parsed.unparseable,
    warnings,
  };
}
