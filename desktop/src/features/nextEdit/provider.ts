/**
 * Deterministic local next-edit provider and request builders.
 *
 * Production ships the deterministic ranker by default; a model-backed
 * provider can be injected later through the same `NextEditProvider`
 * interface without touching the UI or budget pipeline.
 */

import { rankNextEditCandidates } from "./ranking";
import type {
  CandidateLocation,
  EditHunk,
  NextEditProvider,
  RecentEdit,
} from "./types";

const MAX_CANDIDATE_LINES = 4_000;
const MAX_RECENT_EDITS = 5;

function abortError(): Error {
  const error = new Error("next-edit prediction aborted");
  error.name = "AbortError";
  return error;
}

export function createDeterministicNextEditProvider(): NextEditProvider {
  return {
    async predict(request, options) {
      if (options?.signal?.aborted) throw abortError();
      const ranked = rankNextEditCandidates(request);
      if (options?.signal?.aborted) throw abortError();
      return ranked;
    },
  };
}

/**
 * Turn the open file's lines into candidate edit locations. Linear in file
 * size and capped so a huge paste cannot stall the editor.
 */
export function candidateLocationsFromText(
  path: string,
  content: string,
  maxLines = MAX_CANDIDATE_LINES,
): CandidateLocation[] {
  const lines = content.split("\n");
  const limit = Math.min(lines.length, maxLines);
  const candidates: CandidateLocation[] = [];
  for (let index = 0; index < limit; index += 1) {
    candidates.push({
      path,
      line: index + 1,
      column: 1,
      lineText: lines[index] ?? "",
    });
  }
  return candidates;
}

/**
 * Minimal line diff for one user edit: trim the common prefix/suffix and keep
 * the changed middle as one hunk. Sufficient for next-edit symbol extraction
 * and deterministic under tests.
 */
export function hunkFromTextEdit(
  oldText: string,
  newText: string,
): EditHunk | null {
  if (oldText === newText) return null;
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldChanged = oldLines.slice(prefix, oldLines.length - suffix);
  const newChanged = newLines.slice(prefix, newLines.length - suffix);
  if (oldChanged.length === 0 && newChanged.length === 0) return null;
  const startLine = prefix + 1;
  const endLine = startLine + Math.max(0, newChanged.length - 1);
  return {
    oldText: oldChanged.join("\n"),
    newText: newChanged.join("\n"),
    startLine,
    endLine,
  };
}

export function pushRecentEdit(
  recent: readonly RecentEdit[],
  edit: RecentEdit,
  maxEntries = MAX_RECENT_EDITS,
): RecentEdit[] {
  return [...recent, edit].slice(-maxEntries);
}
