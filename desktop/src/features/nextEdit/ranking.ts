/**
 * Pure deterministic next-edit ranking.
 *
 * Given recent diff hunks, the cursor and candidate locations, rank where the
 * next edit most likely belongs and derive a concrete edit. The function is
 * free of clocks, randomness and I/O so tests can pin ordering exactly.
 */

import type {
  CandidateLocation,
  NextEditReason,
  NextEditRequest,
  NextEditSuggestion,
  RecentEdit,
  SuggestedEdit,
} from "./types";

const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]*/g;

// Language keywords and tiny glue tokens carry no next-edit signal.
const STOP_WORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const",
  "continue", "def", "default", "delete", "do", "else", "enum", "export",
  "extends", "false", "finally", "fn", "for", "from", "function", "if",
  "impl", "import", "in", "instanceof", "interface", "let", "new", "null",
  "of", "package", "pass", "private", "protected", "public", "return",
  "self", "static", "struct", "super", "switch", "this", "throw", "true",
  "try", "type", "typeof", "undefined", "use", "var", "void", "while",
  "with", "yield",
]);

const IMPORT_PATTERN =
  /(^|\n)\s*(import\b|from\s+\S+\s+import\b|use\s+|#include\b|const\s+\w+\s*=\s*require\()/m;

export function extractIdentifiers(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(IDENTIFIER)) {
    const token = match[0];
    if (token.length < 2 || STOP_WORDS.has(token)) continue;
    seen.add(token);
  }
  return [...seen].sort();
}

interface SymbolDelta {
  introduced: string[];
  removed: string[];
  importAdded: boolean;
  recentPaths: string[];
}

export function detectSymbolDelta(recentEdits: RecentEdit[]): SymbolDelta {
  const introduced = new Set<string>();
  const removed = new Set<string>();
  const recentPaths: string[] = [];
  let importAdded = false;

  for (const edit of recentEdits) {
    recentPaths.push(edit.path);
    for (const hunk of edit.hunks) {
      const oldTokens = new Set(extractIdentifiers(hunk.oldText));
      const newTokens = new Set(extractIdentifiers(hunk.newText));
      for (const token of newTokens) {
        if (!oldTokens.has(token)) introduced.add(token);
      }
      for (const token of oldTokens) {
        if (!newTokens.has(token)) removed.add(token);
      }
      if (
        IMPORT_PATTERN.test(hunk.newText) &&
        !IMPORT_PATTERN.test(hunk.oldText)
      ) {
        importAdded = true;
      }
    }
  }

  return {
    introduced: [...introduced].sort(),
    removed: [...removed].sort(),
    importAdded,
    recentPaths: [...new Set(recentPaths)],
  };
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function isTestPath(path: string): boolean {
  const normalized = normalizePath(path);
  return /(^|\/)(__tests__\/|[^/]+\.(test|spec)\.[^/]+$)/.test(normalized);
}

function baseStem(path: string): string {
  const normalized = normalizePath(path);
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base
    .replace(/\.(test|spec)(?=\.[^.]+$)/, "")
    .replace(/\.[^.]+$/, "");
}

interface PairBonus {
  score: number;
  reason: NextEditReason;
}

export function pairedFileBonus(
  recentPath: string,
  candidatePath: string,
): PairBonus | null {
  const recentTest = isTestPath(recentPath);
  const candidateTest = isTestPath(candidatePath);
  if (recentTest === candidateTest) return null;
  if (baseStem(recentPath) !== baseStem(candidatePath)) return null;
  return recentTest
    ? { score: 40, reason: "paired-test-to-implementation" }
    : { score: 35, reason: "paired-implementation-to-test" };
}

function insideEditedHunk(
  candidate: CandidateLocation,
  recentEdits: RecentEdit[],
): boolean {
  for (const edit of recentEdits) {
    if (normalizePath(edit.path) !== normalizePath(candidate.path)) continue;
    for (const hunk of edit.hunks) {
      if (candidate.line >= hunk.startLine && candidate.line <= hunk.endLine) {
        return true;
      }
    }
  }
  return false;
}

function renameEdit(
  candidate: CandidateLocation,
  from: string,
  to: string,
): SuggestedEdit | null {
  for (const match of candidate.lineText.matchAll(IDENTIFIER)) {
    if (match[0] !== from || match.index === undefined) continue;
    const startColumn = match.index + 1;
    return {
      startLine: candidate.line,
      startColumn,
      endLine: candidate.line,
      endColumn: startColumn + from.length,
      oldText: from,
      newText: to,
    };
  }
  return null;
}

function reasonFor(
  pair: PairBonus | null,
  importAdded: boolean,
  sharedIntroduced: string[],
  sharedRemoved: string[],
  introduced: string[],
): NextEditReason {
  if (pair) return pair.reason;
  if (importAdded && sharedIntroduced.length > 0) return "import-usage";
  if (sharedRemoved.length > 0 && introduced.length > 0) return "rename";
  return "symbol-match";
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Rank every candidate with a non-zero signal and attach a concrete edit.
 * Ties break on path, line, column and id so ordering is reproducible.
 */
export function rankNextEditCandidates(
  request: NextEditRequest,
): NextEditSuggestion[] {
  const delta = detectSymbolDelta(request.recentEdits);
  const suggestions: NextEditSuggestion[] = [];

  for (const candidate of request.candidates) {
    if (insideEditedHunk(candidate, request.recentEdits)) continue;
    const lineTokens = new Set(extractIdentifiers(candidate.lineText));
    const sharedIntroduced = delta.introduced.filter((token) =>
      lineTokens.has(token),
    );
    const sharedRemoved = delta.removed.filter((token) =>
      lineTokens.has(token),
    );

    let pair: PairBonus | null = null;
    for (const recentPath of delta.recentPaths) {
      const bonus = pairedFileBonus(recentPath, candidate.path);
      if (bonus && (!pair || bonus.score > pair.score)) pair = bonus;
    }

    let edit: SuggestedEdit | null = candidate.proposedEdit ?? null;
    if (
      !edit &&
      sharedRemoved.length > 0 &&
      delta.introduced.length > 0
    ) {
      edit = renameEdit(
        candidate,
        sharedRemoved[0],
        delta.introduced[0],
      );
    }
    if (!edit) continue;

    let score =
      sharedIntroduced.length * 20 + sharedRemoved.length * 10;
    if (delta.importAdded && sharedIntroduced.length > 0) score += 25;
    if (pair) score += pair.score;
    if (normalizePath(candidate.path) === normalizePath(request.cursor.path)) {
      score += 5;
      score += Math.max(
        0,
        4 - Math.floor(Math.abs(candidate.line - request.cursor.line) / 10),
      );
    }
    if (
      delta.recentPaths.some(
        (recentPath) =>
          normalizePath(recentPath) === normalizePath(candidate.path),
      )
    ) {
      score += 5;
    }
    if (score <= 0) continue;

    const reason = reasonFor(
      pair,
      delta.importAdded,
      sharedIntroduced,
      sharedRemoved,
      delta.introduced,
    );
    suggestions.push({
      id: `${candidate.path}:${candidate.line}:${candidate.column}:${reason}`,
      path: candidate.path,
      line: candidate.line,
      column: candidate.column,
      score,
      reason,
      edit,
    });
  }

  return suggestions.sort(
    (left, right) =>
      right.score - left.score ||
      compareStrings(left.path, right.path) ||
      left.line - right.line ||
      left.column - right.column ||
      compareStrings(left.id, right.id),
  );
}

/** Convenience for callers that only need the strongest prediction. */
export function predictTopNextEdit(
  request: NextEditRequest,
): NextEditSuggestion | null {
  return rankNextEditCandidates(request)[0] ?? null;
}
