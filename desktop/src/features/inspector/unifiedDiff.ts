import { structuredPatch } from "diff";
import { getChangeKey, parseDiff } from "react-diff-view";
import type { FileData, HunkData } from "react-diff-view";

import type { DiffHunk, FileDiff } from "../../generated/app-server";

/** Maximum context lines the review surface will request. */
export const MAX_CONTEXT_LINES = 50;

function splitLines(text: string): string[] {
  if (!text) return [];
  const withoutTrailingNewline = text.endsWith("\n")
    ? text.slice(0, -1)
    : text;
  return withoutTrailingNewline.split("\n");
}

function hunkSides(hunk: DiffHunk): { oldLines: string[]; newLines: string[] } {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const line of hunk.lines) {
    if (line.kind === "context") {
      oldLines.push(line.text);
      newLines.push(line.text);
    } else if (line.kind === "deletion") {
      oldLines.push(line.text);
    } else if (line.kind === "addition") {
      newLines.push(line.text);
    }
  }
  return { oldLines, newLines };
}

/**
 * Serialize the structured `git/diff` result into unified diff text for
 * react-diff-view. This is the single boundary between the typed contract and
 * the parser, so hunk headers and line prefixes must stay exact.
 */
export function toUnifiedDiff(file: FileDiff): string {
  const lines = [
    `diff --git a/${file.path} b/${file.path}`,
    `--- a/${file.path}`,
    `+++ b/${file.path}`,
  ];
  for (const hunk of file.hunks) {
    const heading = hunk.heading ? ` ${hunk.heading}` : "";
    lines.push(
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${heading}`,
    );
    for (const line of hunk.lines) {
      if (line.kind === "addition") lines.push(`+${line.text}`);
      else if (line.kind === "deletion") lines.push(`-${line.text}`);
      else if (line.kind === "context") lines.push(` ${line.text}`);
      else if (
        line.kind === "meta" &&
        /^\\ No newline at end of file/.test(line.text)
      ) {
        lines.push(line.text);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Parse unified diff text and return the first file, or null when empty. */
export function parseUnifiedFile(text: string): FileData | null {
  const files = parseDiff(text);
  return files[0] ?? null;
}

function matches(lines: string[], start: number, block: string[]): boolean {
  if (start < 0 || start + block.length > lines.length) return false;
  for (let index = 0; index < block.length; index += 1) {
    if (lines[start + index] !== block[index]) return false;
  }
  return true;
}

/**
 * Reconstruct the old (HEAD) side by reverse-applying every hunk in the
 * working-tree diff to the current file content. Hunks already reverted are
 * left alone so partially reviewed files still reconstruct correctly.
 */
export function reconstructOldContent(
  file: FileDiff,
  currentContent: string,
): string {
  let content = currentContent;
  for (const hunk of [...file.hunks].reverse()) {
    const { oldLines, newLines } = hunkSides(hunk);
    const lines = splitLines(content);
    const oldStart = Math.max(hunk.oldStart - 1, 0);
    const newStart = Math.max(hunk.newStart - 1, 0);
    let start: number;
    let block: string[];
    let target: string[];
    if (matches(lines, newStart, newLines)) {
      start = newStart;
      block = newLines;
      target = oldLines;
    } else if (matches(lines, oldStart, oldLines)) {
      continue;
    } else {
      continue;
    }
    const result = lines.slice(0, start).concat(target, lines.slice(start + block.length));
    if (result.length === 0) {
      content = "";
    } else {
      const trailing = content.endsWith("\n");
      content = `${result.join("\n")}${trailing ? "\n" : ""}`;
    }
  }
  return content;
}

function unifiedFromStructuredPatch(
  path: string,
  hunks: NonNullable<ReturnType<typeof structuredPatch>>["hunks"],
): string {
  const lines = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
  ];
  for (const hunk of hunks) {
    lines.push(
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    );
    lines.push(...hunk.lines);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Recompute the diff with more context lines using jsdiff after reconstructing
 * the old side. Returns null when the file cannot be expanded honestly
 * (binary, deleted, no hunks, truncated read).
 */
export function expandContext(
  file: FileDiff,
  currentContent: string,
  oldContent: string | null,
  contextLines: number,
  truncated = false,
): FileData | null {
  if (
    truncated ||
    file.binary ||
    file.status === "deleted" ||
    file.hunks.length === 0
  ) {
    return null;
  }
  const context = Math.max(
    0,
    Math.min(MAX_CONTEXT_LINES, Math.floor(contextLines)),
  );
  const old = oldContent ?? reconstructOldContent(file, currentContent);
  const patch = structuredPatch(
    file.path,
    file.path,
    old,
    currentContent,
    "",
    "",
    { context },
  );
  if (!patch.hunks.length) return null;
  return parseUnifiedFile(unifiedFromStructuredPatch(file.path, patch.hunks));
}

/** Find the react-diff-view change key for an original structured hunk. */
export function hunkChangeKey(
  parsedHunks: HunkData[],
  hunk: DiffHunk,
): string | null {
  const firstChange = hunk.lines.find(
    (line) => line.kind === "deletion" || line.kind === "addition",
  );
  if (!firstChange) return null;
  for (const parsedHunk of parsedHunks) {
    for (const change of parsedHunk.changes) {
      if (
        firstChange.kind === "deletion" &&
        "isDelete" in change &&
        change.isDelete &&
        change.lineNumber === firstChange.oldLine &&
        change.content === firstChange.text
      ) {
        return getChangeKey(change);
      }
      if (
        firstChange.kind === "addition" &&
        "isInsert" in change &&
        change.isInsert &&
        change.lineNumber === firstChange.newLine &&
        change.content === firstChange.text
      ) {
        return getChangeKey(change);
      }
    }
  }
  return null;
}
