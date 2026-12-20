/**
 * Audit log export. Reads the local append-only JSONL log
 * (`~/.dirgha/audit/events.jsonl` by default) and produces an offline
 * export as NDJSON or a JSON array. No network, no mutation.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export interface ExportedAuditEntry {
  ts: string;
  kind: string;
  actor?: string;
  summary?: string;
  [key: string]: unknown;
}

export interface AuditExportOptions {
  /** Explicit audit file path; defaults to ~/.dirgha/audit/events.jsonl. */
  path?: string;
  format?: "ndjson" | "json";
  /** Only include entries with ts >= since (ISO string). */
  since?: string;
  /** Only include entries whose kind is in this list. */
  kinds?: readonly string[];
}

export interface AuditExportResult {
  entries: ExportedAuditEntry[];
  content: string;
  count: number;
}

export function defaultAuditPath(): string {
  return join(homedir(), ".dirgha", "audit", "events.jsonl");
}

export function readAuditEntries(path: string = defaultAuditPath()): ExportedAuditEntry[] {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: ExportedAuditEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as ExportedAuditEntry;
      if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") {
        out.push(parsed);
      }
    } catch {
      // Skip malformed lines.
    }
  }
  return out;
}

export function exportAuditLog(options: AuditExportOptions = {}): AuditExportResult {
  const path = options.path ?? defaultAuditPath();
  const format = options.format ?? "ndjson";
  const kinds = options.kinds ? new Set(options.kinds) : null;
  const entries = readAuditEntries(path).filter((entry) => {
    if (kinds && !kinds.has(entry.kind)) return false;
    if (options.since && String(entry.ts ?? "") < options.since) return false;
    return true;
  });
  const content =
    format === "json"
      ? JSON.stringify(entries, null, 2) + "\n"
      : entries.map((entry) => JSON.stringify(entry)).join("\n") +
        (entries.length > 0 ? "\n" : "");
  return { entries, content, count: entries.length };
}

/** Write an export string to disk, creating parent directories. */
export function writeAuditExport(outPath: string, content: string): void {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, content, "utf8");
}
