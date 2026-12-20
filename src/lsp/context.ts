/**
 * Diagnostics formatting and bounded workspace discovery for agent context.
 *
 * Diagnostics are emitted one per line as:
 *   file:line:severity:message
 * with 1-based line numbers, deduped and bounded by both entry count and
 * total character budget so a noisy language server cannot flood the prompt.
 */

import fs from "node:fs";
import path from "node:path";
import type { Diagnostic } from "./client.js";
import type { LspServerConfig } from "./config.js";

export interface FormatDiagnosticsOptions {
  maxEntries?: number;
  maxChars?: number;
  /** When set, file paths are rendered relative to this directory. */
  relativeTo?: string;
  /** Maximum characters per diagnostic message. Default 300. */
  maxMessageChars?: number;
}

export interface FormattedDiagnostics {
  text: string;
  entries: string[];
  /** Unique diagnostics seen before bounding. */
  total: number;
  /** Diagnostics omitted by entry/character bounds. */
  omitted: number;
  truncated: boolean;
}

export function severityLabel(severity: number | undefined): string {
  switch (severity) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "info";
    case 4:
      return "hint";
    default:
      return "info";
  }
}

function displayPath(file: string, relativeTo?: string): string {
  if (!relativeTo) return file;
  const rel = path.relative(relativeTo, file);
  if (!rel || rel.startsWith("..")) return file;
  return rel.split(path.sep).join("/");
}

function normalizeMessage(message: string, maxChars: number): string {
  const oneLine = String(message ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Format diagnostics keyed by file path into bounded, deduped lines.
 */
export function formatDiagnosticsForContext(
  diagnosticsByFile: Record<string, Diagnostic[]>,
  options: FormatDiagnosticsOptions = {},
): FormattedDiagnostics {
  const maxEntries = Math.max(1, options.maxEntries ?? 50);
  const maxChars = Math.max(80, options.maxChars ?? 4000);
  const maxMessageChars = Math.max(20, options.maxMessageChars ?? 300);

  const seen = new Set<string>();
  const records: Array<{
    file: string;
    line: number;
    severity: string;
    message: string;
    lineText: string;
  }> = [];

  for (const [file, items] of Object.entries(diagnosticsByFile)) {
    if (!Array.isArray(items)) continue;
    const shownFile = displayPath(file, options.relativeTo);
    for (const item of items) {
      if (!item || typeof item.message !== "string") continue;
      const line = (item.range?.start?.line ?? 0) + 1;
      const severity = severityLabel(item.severity);
      const message = normalizeMessage(item.message, maxMessageChars);
      if (!message) continue;
      const dedupeKey = `${shownFile}\u0000${line}\u0000${severity}\u0000${message}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      records.push({
        file: shownFile,
        line,
        severity,
        message,
        lineText: `${shownFile}:${line}:${severity}:${message}`,
      });
    }
  }

  records.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.severity.localeCompare(b.severity) ||
      a.message.localeCompare(b.message),
  );

  const total = records.length;
  const candidates = records.slice(0, maxEntries).map((r) => r.lineText);

  const chosen: string[] = [];
  let length = 0;
  for (const line of candidates) {
    const extra = (chosen.length > 0 ? 1 : 0) + line.length;
    if (length + extra > maxChars) break;
    chosen.push(line);
    length += extra;
  }

  let omitted = total - chosen.length;
  let marker =
    omitted > 0 ? `\n[... ${omitted} more diagnostic(s) omitted]` : "";
  while (chosen.length > 0 && length + marker.length > maxChars) {
    const removed = chosen.pop() as string;
    length -= removed.length + (chosen.length > 0 ? 1 : 0);
    omitted += 1;
    marker = `\n[... ${omitted} more diagnostic(s) omitted]`;
  }
  if (length + marker.length > maxChars) marker = "";

  if (chosen.length === 0 && candidates.length > 0) {
    const raw = candidates[0];
    chosen.push(`${raw.slice(0, Math.max(0, maxChars - 1))}…`);
    omitted = total - 1;
    marker = "";
  }

  let text = chosen.join("\n") + marker;
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return {
    text,
    entries: chosen,
    total,
    omitted,
    truncated: omitted > 0,
  };
}

/** Convenience wrapper returning only the formatted text. */
export function renderDiagnosticsContext(
  diagnosticsByFile: Record<string, Diagnostic[]>,
  options: FormatDiagnosticsOptions = {},
): string {
  return formatDiagnosticsForContext(diagnosticsByFile, options).text;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".cache",
  ".turbo",
  "vendor",
]);

/**
 * Find up to `maxFiles` source files under `cwd` whose extension is served
 * by one of the configured servers. Bounded walk; never throws.
 */
export function discoverSourceFiles(
  cwd: string,
  servers: readonly LspServerConfig[],
  maxFiles = 8,
): string[] {
  const extensions = new Set<string>();
  for (const server of servers) {
    if (server.enabled === false) continue;
    for (const ext of server.extensions) extensions.add(ext);
  }
  if (extensions.size === 0 || maxFiles <= 0) return [];

  const results: string[] = [];
  const root = path.resolve(cwd);
  let visited = 0;
  const maxVisited = 2000;

  const walk = (dir: string, depth: number): void => {
    if (results.length >= maxFiles || depth > 5 || visited > maxVisited) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles || visited > maxVisited) return;
      visited += 1;
      if (entry.name.startsWith(".") && entry.name !== ".") {
        if (entry.isDirectory()) continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
        results.push(full);
      }
    }
  };
  walk(root, 0);
  return results;
}
