/**
 * `-m/--model` resolution: aliases, exact ids, and unique fuzzy/partial ids.
 *
 * A query that matches exactly one catalogue model resolves to that model's
 * canonical id. A query that matches several returns a clear error listing
 * the candidates instead of silently picking one. A query that matches none
 * is passed through unchanged so provider-qualified custom ids keep working.
 */

import { buildModelCatalogue } from "../intelligence/model-catalogue.js";
import { resolveModelAlias } from "../intelligence/prices.js";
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
  if (res.kind === "exact") return { model: res.id };
  if (res.kind === "unique") {
    return { model: res.id, expanded: res.id !== raw };
  }
  if (res.kind === "ambiguous") {
    return {
      model: aliased,
      error: formatAmbiguousModelError(raw, res.candidates, res.total),
    };
  }
  return { model: aliased };
}
