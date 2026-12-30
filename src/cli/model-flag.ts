/**
 * `-m/--model` resolution: aliases, exact ids, and unique fuzzy/partial ids.
 *
 * A query that matches exactly one catalogue model resolves to that model's
 * canonical id. A query that matches several returns a clear error listing
 * the candidates instead of silently picking one. A query that matches none
 * is passed through unchanged so provider-qualified custom ids keep working.
 */

import { buildModelCatalogue } from "../intelligence/model-catalogue.js";
import { PRICES, resolveModelAlias } from "../intelligence/prices.js";
import {
  formatAmbiguousModelError,
  resolveModelSelection,
  type ModelChoice,
} from "../intelligence/model-search.js";

let cachedCatalogue: ModelChoice[] | null = null;

function catalogue(): ModelChoice[] {
  if (!cachedCatalogue) cachedCatalogue = buildModelCatalogue();
  return cachedCatalogue;
}

function hasKey(envVar: string): boolean {
  return (process.env[envVar] ?? "").trim().length > 0;
}

/**
 * `deepseek/<model>` is both an OpenRouter model id (listed under OpenRouter in
 * `dirgha models list`) and the native DeepSeek prefix. When no DeepSeek key is
 * configured but an OpenRouter key is, route the id explicitly through
 * OpenRouter instead of failing on the missing native key.
 */
function disambiguateProviderPrefix(id: string): string {
  if (
    id.startsWith("deepseek/") &&
    !hasKey("DEEPSEEK_API_KEY") &&
    hasKey("OPENROUTER_API_KEY") &&
    PRICES.some((p) => p.provider === "openrouter" && p.model === id)
  ) {
    return `openrouter/${id}`;
  }
  return id;
}

export interface ResolvedModelFlag {
  model: string;
  /** Set when the query was ambiguous; callers print it and exit non-zero. */
  error?: string;
  /** True when a partial/fuzzy query was expanded to a canonical id. */
  expanded?: boolean;
}

export function resolveModelFlag(raw: string): ResolvedModelFlag {
  const aliased = resolveModelAlias(raw);
  const res = resolveModelSelection(raw, catalogue());
  if (res.kind === "exact") return { model: disambiguateProviderPrefix(res.id) };
  if (res.kind === "unique") {
    const model = disambiguateProviderPrefix(res.id);
    return { model, expanded: model !== raw };
  }
  if (res.kind === "ambiguous") {
    return {
      model: aliased,
      error: formatAmbiguousModelError(raw, res.candidates, res.total),
    };
  }
  return { model: disambiguateProviderPrefix(aliased) };
}
