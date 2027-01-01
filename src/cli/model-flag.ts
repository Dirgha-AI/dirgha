/**
 * `-m/--model` resolution: aliases, exact ids, unique fuzzy/partial ids and the
 * `#<variant>` reasoning-effort suffix (`provider/model#high`).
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

export interface ModelVariantSplit {
  /** Model id or alias without the `#variant` suffix. */
  model: string;
  /** Reasoning-effort variant from `#<variant>`, when present. */
  variant?: string;
}

const VARIANT_TOKEN = /^[a-z][a-z0-9_-]*$/i;

/**
 * Split `provider/model#high` into its model id and variant. A `#` that does
 * not end in a simple variant token (for example a literal model name with
 * `#`) is left untouched.
 */
export function splitModelVariant(raw: string): ModelVariantSplit {
  const hash = raw.lastIndexOf("#");
  if (hash <= 0 || hash === raw.length - 1) return { model: raw };
  const variant = raw.slice(hash + 1).trim();
  const model = raw.slice(0, hash).trim();
  if (!model || !VARIANT_TOKEN.test(variant)) return { model: raw };
  return { model, variant };
}

/**
 * Validate `variant` against the catalogue entry for `id`. Unknown/custom ids
 * (not in the catalogue) accept the variant as given.
 */
export function validateModelVariant(id: string, variant: string): string | undefined {
  const entry = catalogue().find(
    (m) => m.id === id || id.endsWith(`/${m.id}`),
  ) as { variants?: readonly string[] } | undefined;
  if (!entry) return undefined;
  const variants = entry.variants ?? [];
  if (variants.length === 0) {
    return `Model "${id}" has no reasoning variants (got "#${variant}").`;
  }
  if (!variants.includes(variant)) {
    return `Unknown variant "#${variant}" for ${id}. Available: ${variants.join(", ")}.`;
  }
  return undefined;
}

export interface ResolvedModelFlag {
  model: string;
  /** Reasoning-effort variant from `#<variant>`, when the flag carried one. */
  variant?: string;
  /** Set when the query was ambiguous; callers print it and exit non-zero. */
  error?: string;
  /** True when a partial/fuzzy query was expanded to a canonical id. */
  expanded?: boolean;
}

export function resolveModelFlag(raw: string): ResolvedModelFlag {
  const { model: base, variant } = splitModelVariant(raw);
  const aliased = resolveModelAlias(base);
  const res = resolveModelSelection(base, catalogue());
  let out: ResolvedModelFlag;
  if (res.kind === "exact") {
    out = { model: disambiguateProviderPrefix(res.id) };
  } else if (res.kind === "unique") {
    const model = disambiguateProviderPrefix(res.id);
    out = { model, expanded: model !== base };
  } else if (res.kind === "ambiguous") {
    out = {
      model: aliased,
      error: formatAmbiguousModelError(base, res.candidates, res.total),
    };
  } else {
    out = { model: disambiguateProviderPrefix(aliased) };
  }
  if (variant !== undefined) {
    out.variant = variant;
    if (!out.error) {
      const error = validateModelVariant(out.model, variant);
      if (error) out.error = error;
    }
  }
  return out;
}
