/**
 * String-replace edit: exact match first, single-edit fuzzy fallback.
 *
 * The exact substring is always tried first. When it is missing on the
 * single-edit path (replaceAll stays exact-only), the match is retried in a
 * normalised view: trailing whitespace stripped per line, Unicode quotes and
 * dashes folded to ASCII, special spaces folded to a regular space, NFKC.
 * Untouched lines keep their original bytes; only the lines the match touches
 * are rewritten from the normalised view. Every fuzzy edit is recorded in the
 * tool result metadata and the audit log so a reviewer can see it.
 *
 * Misses teach the model: a not-found error includes the closest matching
 * line when similarity is at least 0.5 (Dice coefficient over character
 * bigrams) and says to re-read the file if the text came from memory; an
 * ambiguous match lists up to 10 occurrence line numbers and the total count.
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import type { Tool } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import { summariseDiff, unifiedDiff } from "./diff.js";
import { decodeLiteralUnicodeEscapes, isValidCwdPath } from "../utils/fs.js";
import { appendAudit } from "../audit/writer.js";

interface Input {
  path?: string;
  /** Alias for `path` — LSP tools use `filePath`; fs tools accept both. */
  filePath?: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

interface EditOutput {
  replacements: number;
  added: number;
  removed: number;
  usedFuzzyMatch: boolean;
}

function resolvePath(raw: Record<string, unknown>): string {
  const filePath = typeof raw.filePath === "string" ? raw.filePath : undefined;
  const path = typeof raw.path === "string" ? raw.path : undefined;
  const resolved = path ?? filePath;
  if (!resolved) throw new Error("fs_edit requires 'path' or 'filePath'");
  return resolved;
}

/**
 * Normalise text for fuzzy matching. Applied only after an exact match fails
 * on the single-edit path. Line count is preserved, so line numbers map back
 * to the original file.
 */
export function normalizeForFuzzyMatch(text: string): string {
  return (
    text
      .normalize("NFKC")
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
      .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
      .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
      .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")
  );
}

/** Names of the normalisations that actually changed the text. */
export function fuzzyNormalisationsApplied(original: string): string[] {
  const applied: string[] = [];
  if (original.normalize("NFKC") !== original) applied.push("nfkc");
  const lines = original.split("\n");
  if (lines.some((line) => line !== line.trimEnd())) applied.push("trailing-whitespace");
  if (/[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F]/.test(original)) applied.push("smart-quotes");
  if (/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/.test(original)) applied.push("dashes");
  if (/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/.test(original)) applied.push("spaces");
  return applied;
}

/** 1-indexed line numbers of every occurrence of `needle` in `haystack`. */
export function findOccurrenceLineNumbers(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const lines: number[] = [];
  let from = 0;
  let line = 1;
  let idx = haystack.indexOf(needle, from);
  while (idx !== -1) {
    for (let i = from; i < idx; i++) if (haystack[i] === "\n") line++;
    lines.push(line);
    from = idx + needle.length;
    idx = haystack.indexOf(needle, from);
  }
  return lines;
}

const CLOSEST_MATCH_MIN_SIMILARITY = 0.5;
const CLOSEST_MATCH_MAX_PROBE_LINES = 10;
const CLOSEST_MATCH_MAX_LINE_LENGTH = 160;

function toBigrams(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i++) {
    const gram = text.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/** Dice coefficient over character bigrams: 2*|A∩B| / (|A|+|B|). */
function bigramSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  let total = 0;
  for (const [gram, countA] of a) {
    total += countA;
    const countB = b.get(gram);
    if (countB !== undefined) overlap += Math.min(countA, countB);
  }
  for (const count of b.values()) total += count;
  return total === 0 ? 0 : (2 * overlap) / total;
}

interface ClosestMatchHint {
  lineNumber: number;
  line: string;
  similarity: number;
}

/**
 * Best-effort "did you mean this?" location for the not-found path: slides a
 * window as tall as oldString over the file and returns the best-scoring
 * window start. Both sides are fuzzy-normalised and left-trimmed per line so
 * trailing whitespace, quote/dash variants and indentation drift do not hide
 * a near miss; the returned line keeps its original leading whitespace.
 */
export function findClosestMatchHint(content: string, oldText: string): ClosestMatchHint | undefined {
  const contentLines = normalizeForFuzzyMatch(content).split("\n");
  const contentGrams = contentLines.map((line) => toBigrams(line.trim()));

  const probeSource = normalizeForFuzzyMatch(oldText).split("\n");
  while (probeSource.length > 0 && probeSource[0].trim().length === 0) probeSource.shift();
  while (probeSource.length > 0 && probeSource[probeSource.length - 1].trim().length === 0) probeSource.pop();
  const probeLines = probeSource.slice(0, CLOSEST_MATCH_MAX_PROBE_LINES);
  if (probeLines.length === 0) return undefined;
  const probeGrams = probeLines.map((line) => toBigrams(line.trim()));
  const probeBlank = probeLines.map((line) => line.trim().length === 0);

  let best: ClosestMatchHint | undefined;
  for (let start = 0; start < contentLines.length; start++) {
    let score = 0;
    let compared = 0;
    for (let i = 0; i < probeLines.length; i++) {
      if (probeBlank[i]) continue;
      const candidate = contentGrams[start + i];
      if (candidate === undefined) break;
      score += bigramSimilarity(probeGrams[i], candidate);
      compared++;
    }
    if (compared === 0) continue;
    const similarity = score / compared;
    if (best === undefined || similarity > best.similarity) {
      best = { lineNumber: start + 1, line: contentLines[start], similarity };
    }
  }

  if (best === undefined || best.similarity < CLOSEST_MATCH_MIN_SIMILARITY) return undefined;
  return best;
}

function formatClosestMatchHint(hint: ClosestMatchHint): string {
  const line =
    hint.line.length > CLOSEST_MATCH_MAX_LINE_LENGTH
      ? `${hint.line.slice(0, CLOSEST_MATCH_MAX_LINE_LENGTH)}...`
      : hint.line;
  return ` Closest match is near line ${hint.lineNumber}: ${line}`;
}

function notFoundMessage(path: string, content: string, oldString: string): string {
  const hint = findClosestMatchHint(content, oldString);
  const closest = hint ? formatClosestMatchHint(hint) : "";
  return (
    `oldString not found in ${path}. The oldString must match the file's current text exactly, ` +
    `including whitespace and newlines. If oldString came from memory or an earlier read, the ` +
    `file may have changed since — re-read it and retry with the current text.${closest}`
  );
}

function ambiguousMessage(path: string, count: number, lines: number[]): string {
  const shown = lines.slice(0, 10).join(", ");
  const more = lines.length > 10 ? ` ... (${count} total)` : "";
  const suffix = lines.length > 0 ? ` (lines ${shown}${more})` : "";
  return (
    `oldString matches ${count} locations in ${path}${suffix}. ` +
    `Set replaceAll=true, or include more context to disambiguate.`
  );
}

/**
 * Apply a fuzzy match found in normalised space while preserving untouched
 * lines from the original file. Only the lines the match touches are
 * rewritten from the normalised view.
 */
function applyFuzzyReplacement(
  original: string,
  fuzzyContent: string,
  fuzzyOld: string,
  fuzzyNew: string,
  fuzzyIndex: number,
): string {
  const originalLines = original.split("\n");
  const fuzzyLines = fuzzyContent.split("\n");

  let startLine = 0;
  let startCol = 0;
  for (let i = 0; i < fuzzyIndex; i++) {
    if (fuzzyContent[i] === "\n") {
      startLine++;
      startCol = 0;
    } else {
      startCol++;
    }
  }

  const lastIndex = fuzzyIndex + fuzzyOld.length - 1;
  let endLine = startLine;
  let endCol = startCol;
  for (let i = fuzzyIndex; i <= lastIndex; i++) {
    if (fuzzyContent[i] === "\n") {
      endLine++;
      endCol = 0;
    } else {
      endCol++;
    }
  }

  const beforeMatch = fuzzyLines[startLine].slice(0, startCol);
  const afterMatch = fuzzyLines[endLine].slice(endCol);
  const replacementLines = `${beforeMatch}${fuzzyNew}${afterMatch}`.split("\n");
  return [
    ...originalLines.slice(0, startLine),
    ...replacementLines,
    ...originalLines.slice(endLine + 1),
  ].join("\n");
}

export const fsEditTool: Tool = {
  name: "fs_edit",
  description:
    "Replace a substring in a file. Exact match is tried first; a single edit falls back to a " +
    "normalised match (trailing whitespace, Unicode quotes/dashes/spaces) and records that it " +
    "did. Fails on ambiguity (multiple matches) unless replaceAll is set (exact-only). Use " +
    "larger context around oldString to disambiguate.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      filePath: { type: "string", description: "Alias for `path`." },
      oldString: { type: "string" },
      newString: { type: "string" },
      replaceAll: {
        type: "boolean",
        description:
          "Replace every exact occurrence (skip the uniqueness check). Exact-only: no fuzzy normalisation.",
      },
    },
    required: ["oldString", "newString"],
  },
  requiresApproval: () => true,
  async execute(
    rawInput: unknown,
    ctx,
  ): Promise<ToolResult<EditOutput>> {
    const input = rawInput as Input;
    const resolvedPath = resolvePath(rawInput as Record<string, unknown>);
    const check = isValidCwdPath(ctx.cwd, resolvedPath, { allowOutside: ctx.autoApprove === true && (ctx.sandboxMode === 'off' || ctx.sandboxMode == null), extraRoots: ctx.writableRoots });
    if (!check.valid) return { content: check.error, isError: true };
    const abs = check.resolved;
    const info = await stat(abs).catch(() => undefined);
    if (!info || !info.isFile())
      return { content: `No such file: ${resolvedPath}`, isError: true };
    const before = await readFile(abs, "utf8");

    const oldString = decodeLiteralUnicodeEscapes(input.oldString);
    const newString = decodeLiteralUnicodeEscapes(input.newString);

    if (oldString === newString) {
      return {
        content: "oldString and newString are identical; nothing to do.",
        isError: true,
      };
    }

    let after: string;
    let replacements: number;
    let usedFuzzyMatch = false;
    let fuzzyNormalisations: string[] = [];

    const exactCount = countOccurrences(before, oldString);
    if (exactCount > 0) {
      if (exactCount > 1 && !input.replaceAll) {
        const lines = findOccurrenceLineNumbers(before, oldString);
        return {
          content: ambiguousMessage(resolvedPath, exactCount, lines),
          isError: true,
          metadata: { occurrences: exactCount, occurrenceLines: lines.slice(0, 10) },
        };
      }
      // Literal replacement: String.replace would interpret `$&`, `$$` and
      // friends in newString, silently corrupting code that contains them.
      after = splitJoin(before, oldString, newString);
      replacements = input.replaceAll ? exactCount : 1;
    } else if (input.replaceAll) {
      // replaceAll is exact-only: no fuzzy normalisation on the bulk path.
      return {
        content: notFoundMessage(resolvedPath, before, oldString),
        isError: true,
      };
    } else {
      const fuzzyContent = normalizeForFuzzyMatch(before);
      const fuzzyOld = normalizeForFuzzyMatch(oldString);
      const fuzzyNew = normalizeForFuzzyMatch(newString);
      const fuzzyIndex = fuzzyOld.length > 0 ? fuzzyContent.indexOf(fuzzyOld) : -1;
      if (fuzzyIndex === -1) {
        return {
          content: notFoundMessage(resolvedPath, before, oldString),
          isError: true,
        };
      }
      const fuzzyCount = countOccurrences(fuzzyContent, fuzzyOld);
      if (fuzzyCount > 1) {
        const lines = findOccurrenceLineNumbers(fuzzyContent, fuzzyOld);
        return {
          content: ambiguousMessage(resolvedPath, fuzzyCount, lines),
          isError: true,
          metadata: {
            occurrences: fuzzyCount,
            occurrenceLines: lines.slice(0, 10),
            usedFuzzyMatch: true,
          },
        };
      }
      after = applyFuzzyReplacement(before, fuzzyContent, fuzzyOld, fuzzyNew, fuzzyIndex);
      replacements = 1;
      usedFuzzyMatch = true;
      fuzzyNormalisations = fuzzyNormalisationsApplied(before);
    }

    const diff = unifiedDiff(before, after, {
      fromLabel: resolvedPath,
      toLabel: resolvedPath,
    });
    const { added, removed } = summariseDiff(diff);

    await writeFile(abs, after, "utf8");

    if (usedFuzzyMatch) {
      void appendAudit({
        kind: "fuzzy_edit",
        actor: ctx.sessionId,
        summary: `fuzzy edit applied to ${resolvedPath} (${fuzzyNormalisations.join(", ") || "normalised match"})`,
        path: resolvedPath,
        usedFuzzyMatch: true,
        fuzzyNormalisations,
        replacements,
      });
    }

    const fuzzyNote = usedFuzzyMatch
      ? ` [fuzzy match: ${fuzzyNormalisations.join(", ") || "normalised"}]`
      : "";
    const summary = `Edited ${resolvedPath}: ${replacements} replacement(s) (+${added} / -${removed})${fuzzyNote}`;
    const content = diff ? `${summary}\n\n${diff}` : summary;

    return {
      content,
      data: { replacements, added, removed, usedFuzzyMatch },
      isError: false,
      metadata: {
        diff,
        added,
        removed,
        replacements,
        usedFuzzyMatch,
        ...(usedFuzzyMatch ? { fuzzyNormalisations } : {}),
      },
    };
  },
};

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) break;
    count++;
    idx = found + needle.length;
  }
  return count;
}

function splitJoin(
  haystack: string,
  needle: string,
  replacement: string,
): string {
  return haystack.split(needle).join(replacement);
}
