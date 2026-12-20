/**
 * Search providers behind the command palette: workspace files and Sessions.
 *
 * Providers are injectable so tests use fakes; the real file provider loads
 * the workspace index lazily through the existing `file/list` RPC and caches
 * it for the Session. Ranking is deterministic and results are bounded.
 */
import type { FileEntry, Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";

export const MAX_FILE_RESULTS = 20;
export const MAX_SESSION_RESULTS = 12;
const MAX_PROVIDER_LIMIT = 50;

export interface PaletteFileResult {
  path: string;
  name: string;
  directory: string;
  score: number;
}

export interface PaletteSessionResult {
  thread: Thread;
  score: number;
}

export interface PaletteSearchProvider<Result> {
  search(query: string, limit?: number): Result[] | Promise<Result[]>;
}

function boundaryBonus(text: string, index: number): number {
  if (index === 0) return 18;
  const previous = text[index - 1];
  return /[\/\\._\-\s]/.test(previous) ? 18 : 0;
}

/**
 * Score a query against a candidate: exact > prefix > substring > subsequence.
 * Returns null when the query cannot be matched at all.
 */
export function fuzzyScore(query: string, candidate: string): number | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const haystack = candidate.toLowerCase();
  if (!haystack) return null;
  if (haystack === needle) return 1000;
  const exactIndex = haystack.indexOf(needle);
  if (exactIndex === 0) {
    return 800 + Math.max(0, 100 - haystack.length);
  }
  if (exactIndex > 0) {
    return (
      600 +
      boundaryBonus(haystack, exactIndex) +
      Math.max(0, 80 - exactIndex)
    );
  }
  let queryIndex = 0;
  let score = 0;
  let lastMatch = -2;
  let contiguous = 0;
  for (
    let textIndex = 0;
    textIndex < haystack.length && queryIndex < needle.length;
    textIndex += 1
  ) {
    if (haystack[textIndex] !== needle[queryIndex]) continue;
    score += 10 + boundaryBonus(haystack, textIndex);
    if (textIndex === lastMatch + 1) {
      contiguous += 1;
      score += 8 + contiguous * 2;
    } else {
      contiguous = 0;
    }
    lastMatch = textIndex;
    queryIndex += 1;
  }
  if (queryIndex < needle.length) return null;
  score -= Math.max(0, haystack.length - needle.length) * 0.2;
  return Math.max(1, Math.round(score));
}

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  return Math.max(1, Math.min(MAX_PROVIDER_LIMIT, Math.floor(limit)));
}

function fileScore(query: string, path: string): number | null {
  const pathScore = fuzzyScore(query, path);
  const slash = path.lastIndexOf("/");
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const nameScore = fuzzyScore(query, name);
  if (pathScore === null && nameScore === null) return null;
  const best = Math.max(
    pathScore ?? 0,
    nameScore === null ? 0 : nameScore + 40,
  );
  return best > 0 ? best : null;
}

/** Rank workspace files for a query, bounded to `limit` (default 20). */
export function searchWorkspaceFiles(
  entries: readonly FileEntry[],
  query: string,
  limit = MAX_FILE_RESULTS,
): PaletteFileResult[] {
  if (!query.trim()) return [];
  const bound = clampLimit(limit, MAX_FILE_RESULTS);
  const results: PaletteFileResult[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const path = entry.path.replace(/\\/g, "/");
    const score = fileScore(query, path);
    if (score === null) continue;
    const slash = path.lastIndexOf("/");
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    const directory = slash > 0 ? path.slice(0, slash) : "";
    results.push({ path, name, directory, score });
  }
  results.sort(
    (left, right) =>
      right.score - left.score ||
      left.path.length - right.path.length ||
      left.path.localeCompare(right.path),
  );
  return results.slice(0, bound);
}

/** Rank Sessions by title/id/workspace match, then recency. */
export function searchSessions(
  threads: readonly Thread[],
  query: string,
  limit = MAX_SESSION_RESULTS,
): PaletteSessionResult[] {
  if (!query.trim()) return [];
  const bound = clampLimit(limit, MAX_SESSION_RESULTS);
  const results: PaletteSessionResult[] = [];
  for (const thread of threads) {
    const titleScore = fuzzyScore(query, thread.title);
    const idScore = fuzzyScore(query, thread.id);
    const pathScore = fuzzyScore(query, thread.workspacePath ?? "");
    const best = Math.max(
      titleScore ?? 0,
      idScore === null ? 0 : idScore + 15,
      pathScore === null ? 0 : pathScore - 10,
    );
    if (best <= 0) continue;
    results.push({ thread, score: best });
  }
  results.sort(
    (left, right) =>
      right.score - left.score ||
      right.thread.updatedAt.localeCompare(left.thread.updatedAt) ||
      left.thread.id.localeCompare(right.thread.id),
  );
  return results.slice(0, bound);
}

export function createSessionSearchProvider(
  threads: readonly Thread[],
): PaletteSearchProvider<PaletteSessionResult> {
  return {
    search: (query, limit) => searchSessions(threads, query, limit),
  };
}

/**
 * Lazily index the workspace file list once per Session; a failed load is
 * not cached so a later search can retry instead of staying silently empty.
 */
export function createFileSearchProvider(
  runtime: ClientRuntime,
  threadId: string | null,
): PaletteSearchProvider<PaletteFileResult> {
  let cached: Promise<FileEntry[]> | null = null;
  const loadEntries = (): Promise<FileEntry[]> => {
    if (!threadId) return Promise.resolve([]);
    if (!cached) {
      cached = runtime
        .request("file/list", { threadId, depth: 4, limit: 750 })
        .then((result) => result.entries)
        .catch((error: unknown) => {
          cached = null;
          throw error;
        });
    }
    return cached;
  };
  return {
    async search(query, limit) {
      if (!threadId || !query.trim()) return [];
      const entries = await loadEntries();
      return searchWorkspaceFiles(entries, query, limit);
    },
  };
}
