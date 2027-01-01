/**
 * Fuzzy model search, ranking, and partial-id resolution.
 *
 * Shared by every model-selection surface: the Ink TUI picker, the readline
 * REPL picker, `dirgha models list|default|info`, `/model <id>`, and the
 * `-m/--model` flag. Pure functions, no I/O.
 *
 * Ranking (best first):
 *   1. exact match          (text === query)
 *   2. prefix match         (text starts with query)
 *   3. substring match      (query appears anywhere in text)
 *   4. subsequence match    (query characters appear in order)
 *
 * Matching is case-insensitive and runs over the model id, the display label
 * and the provider name. Within a tier, id matches beat label matches beat
 * provider matches; ties break on match position/compactness, then on the
 * default and recently-used markers, then on the model id.
 */

import { resolveModelAlias } from "./prices.js";

export type MatchTier = "empty" | "exact" | "prefix" | "substring" | "subsequence";
export type MatchField = "id" | "label" | "provider";

export interface ModelChoice {
  id: string;
  provider: string;
  label?: string;
  inputPerM: number;
  outputPerM: number;
  contextWindow?: number;
  free: boolean;
  default?: boolean;
  recent?: boolean;
}

export interface ModelMatch {
  model: ModelChoice;
  tier: MatchTier;
  field: MatchField;
  score: number;
  positions: number[];
  isDefault: boolean;
  isFavourite: boolean;
  isRecent: boolean;
}

export interface FilterOptions {
  defaultModel?: string;
  favouriteModels?: readonly string[];
  recentModels?: readonly string[];
}

export interface TextMatch {
  tier: Exclude<MatchTier, "empty">;
  score: number;
  positions: number[];
}

export interface FieldMatch extends TextMatch {
  field: MatchField;
}

const TIER_RANK: Record<MatchTier, number> = {
  exact: 0,
  prefix: 1,
  substring: 2,
  subsequence: 3,
  empty: 4,
};

const FIELD_RANK: Record<MatchField, number> = {
  id: 0,
  label: 1,
  provider: 2,
};

const BOUNDARY = new Set(["-", "_", "/", ".", ":", " ", "@"]);

function range(start: number, length: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < length; i++) out.push(start + i);
  return out;
}

/**
 * Match one query against one text. Returns null when the query does not
 * match. Scores are only compared within a tier; higher is better.
 */
export function matchText(query: string, text: string): TextMatch | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const t = text.toLowerCase();
  if (!t) return null;
  if (t === q) {
    return { tier: "exact", score: 1000, positions: range(0, q.length) };
  }
  if (t.startsWith(q)) {
    return {
      tier: "prefix",
      score: 800 - Math.min(150, t.length - q.length),
      positions: range(0, q.length),
    };
  }
  const idx = t.indexOf(q);
  if (idx >= 0) {
    return {
      tier: "substring",
      score: 600 - Math.min(200, idx * 2) - Math.min(100, t.length - q.length),
      positions: range(idx, q.length),
    };
  }
  const positions: number[] = [];
  let from = 0;
  for (let i = 0; i < q.length; i++) {
    const at = t.indexOf(q[i]!, from);
    if (at < 0) return null;
    positions.push(at);
    from = at + 1;
  }
  let score = 300;
  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i]!;
    if (i > 0 && pos === positions[i - 1]! + 1) score += 10;
    if (pos === 0 || BOUNDARY.has(t[pos - 1] ?? "")) score += 6;
  }
  const first = positions[0]!;
  const last = positions[positions.length - 1]!;
  score -= Math.min(60, first * 2);
  score -= Math.min(60, last - first + 1 - q.length);
  return { tier: "subsequence", score: Math.max(1, score), positions };
}

function compareFieldMatch(a: FieldMatch, b: FieldMatch): number {
  const tier = TIER_RANK[a.tier] - TIER_RANK[b.tier];
  if (tier !== 0) return tier;
  const field = FIELD_RANK[a.field] - FIELD_RANK[b.field];
  if (field !== 0) return field;
  return b.score - a.score;
}

/** Best match across the model id, display label, and provider name. */
export function bestFieldMatch(query: string, model: ModelChoice): FieldMatch | null {
  const fields: Array<[MatchField, string | undefined]> = [
    ["id", model.id],
    ["label", model.label],
    ["provider", model.provider],
  ];
  let best: FieldMatch | null = null;
  for (const [field, text] of fields) {
    if (!text) continue;
    const m = matchText(query, text);
    if (!m) continue;
    const candidate: FieldMatch = { tier: m.tier, field, score: m.score, positions: m.positions };
    if (!best || compareFieldMatch(candidate, best) < 0) best = candidate;
  }
  return best;
}

function dedupeById(models: readonly ModelChoice[]): ModelChoice[] {
  const seen = new Set<string>();
  const out: ModelChoice[] = [];
  for (const m of models) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

/**
 * Filter and rank models for a query.
 *
 * Empty query: every model, with the default model first, then recently used
 * models in recency order, then the rest in catalogue order.
 * Non-empty query: ranked matches (see module header).
 */
export function filterModels(
  models: readonly ModelChoice[],
  query: string,
  opts: FilterOptions = {},
): ModelMatch[] {
  const unique = dedupeById(models);
  const defaultId = opts.defaultModel;
  const recentOrder = new Map<string, number>();
  for (const id of opts.recentModels ?? []) {
    if (!recentOrder.has(id)) recentOrder.set(id, recentOrder.size);
  }
  const favouriteOrder = new Map<string, number>();
  for (const id of opts.favouriteModels ?? []) {
    if (!favouriteOrder.has(id)) favouriteOrder.set(id, favouriteOrder.size);
  }
  const isDefault = (m: ModelChoice): boolean => Boolean(defaultId && m.id === defaultId);
  const isFavourite = (m: ModelChoice): boolean => favouriteOrder.has(m.id);
  const isRecent = (m: ModelChoice): boolean => recentOrder.has(m.id);
  const q = query.trim();

  if (!q) {
    const ordered = [...unique].sort((a, b) => {
      const da = isDefault(a) ? 0 : 1;
      const db = isDefault(b) ? 0 : 1;
      if (da !== db) return da - db;
      const fa = favouriteOrder.get(a.id) ?? favouriteOrder.size + 1e6;
      const fb = favouriteOrder.get(b.id) ?? favouriteOrder.size + 1e6;
      if (fa !== fb) return fa - fb;
      const ra = recentOrder.get(a.id) ?? Number.POSITIVE_INFINITY;
      const rb = recentOrder.get(b.id) ?? Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
      return 0;
    });
    return ordered.map((model) => ({
      model,
      tier: "empty" as const,
      field: "id" as const,
      score: 0,
      positions: [],
      isDefault: isDefault(model),
      isFavourite: isFavourite(model),
      isRecent: isRecent(model),
    }));
  }

  const matches: ModelMatch[] = [];
  for (const model of unique) {
    const best = bestFieldMatch(q, model);
    if (!best) continue;
    matches.push({
      model,
      tier: best.tier,
      field: best.field,
      score: best.score,
      positions: best.positions,
      isDefault: isDefault(model),
      isFavourite: isFavourite(model),
      isRecent: isRecent(model),
    });
  }
  matches.sort((a, b) => {
    const tier = TIER_RANK[a.tier] - TIER_RANK[b.tier];
    if (tier !== 0) return tier;
    const field = FIELD_RANK[a.field] - FIELD_RANK[b.field];
    if (field !== 0) return field;
    if (a.score !== b.score) return b.score - a.score;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    if (a.isFavourite !== b.isFavourite) return a.isFavourite ? -1 : 1;
    if (a.isRecent !== b.isRecent) return a.isRecent ? -1 : 1;
    return a.model.id.localeCompare(b.model.id);
  });
  return matches;
}

export type ModelResolution =
  | { kind: "exact"; id: string; model: ModelChoice }
  | { kind: "unique"; id: string; model: ModelChoice }
  | { kind: "ambiguous"; query: string; candidates: ModelChoice[]; total: number }
  | { kind: "none"; query: string };

export const MAX_AMBIGUOUS_CANDIDATES = 8;

/**
 * Resolve a user-typed model query to a catalogue id.
 *
 * - exact id (case-sensitive, then case-insensitive) or alias → exact
 * - otherwise fuzzy matches; substring/prefix matches take precedence over
 *   subsequence-only matches, and duplicate ids across providers collapse
 * - exactly one distinct id → unique
 * - more than one → ambiguous with the top candidates
 * - none → none (callers decide whether to pass the raw id through)
 */
export function resolveModelSelection(
  query: string,
  models: readonly ModelChoice[],
): ModelResolution {
  const raw = query.trim();
  if (!raw) return { kind: "none", query: raw };
  const unique = dedupeById(models);
  const lower = raw.toLowerCase();
  const exact =
    unique.find((m) => m.id === raw) ??
    unique.find((m) => m.id.toLowerCase() === lower);
  if (exact) return { kind: "exact", id: exact.id, model: exact };
  const aliased = resolveModelAlias(raw);
  if (aliased !== raw) {
    const aliasLower = aliased.toLowerCase();
    const aliasExact =
      unique.find((m) => m.id === aliased) ??
      unique.find((m) => m.id.toLowerCase() === aliasLower);
    if (aliasExact) return { kind: "exact", id: aliasExact.id, model: aliasExact };
  }
  const matches = filterModels(unique, raw);
  const strong = matches.filter((m) => m.tier !== "subsequence");
  const pool = strong.length > 0 ? strong : matches;
  const ids = dedupeById(pool.map((m) => m.model));
  if (ids.length === 1) return { kind: "unique", id: ids[0]!.id, model: ids[0]! };
  if (ids.length > 1) {
    return {
      kind: "ambiguous",
      query: raw,
      candidates: ids.slice(0, MAX_AMBIGUOUS_CANDIDATES),
      total: ids.length,
    };
  }
  return { kind: "none", query: raw };
}

/** Compact in/out price per million tokens, or "free" when both are zero. */
export function formatModelPrice(inputPerM: number, outputPerM: number): string {
  if (inputPerM === 0 && outputPerM === 0) return "free";
  const fmt = (v: number): string =>
    v === 0 ? "$0" : v < 0.01 ? "<$0.01" : `$${v.toFixed(2)}`;
  return `${fmt(inputPerM)}/${fmt(outputPerM)}`;
}

/** Human-readable ambiguity error listing the candidate ids. */
export function formatAmbiguousModelError(
  query: string,
  candidates: readonly ModelChoice[],
  total: number = candidates.length,
): string {
  const width = candidates.reduce((max, c) => Math.max(max, c.id.length), 0);
  const providerWidth = candidates.reduce((max, c) => Math.max(max, c.provider.length), 0);
  const lines = [
    `Ambiguous model "${query}" — matches ${total} model${total === 1 ? "" : "s"}. Pass a longer id:`,
    ...candidates.map(
      (c) =>
        `  ${c.id.padEnd(width)}  ${c.provider.padEnd(providerWidth)}  ${formatModelPrice(c.inputPerM, c.outputPerM)}`,
    ),
  ];
  if (total > candidates.length) {
    lines.push(`  … and ${total - candidates.length} more`);
  }
  return lines.join("\n");
}
