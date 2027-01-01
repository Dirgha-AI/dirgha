/**
 * Unified model catalogue for selection surfaces.
 *
 * Merges the per-provider catalogues (which carry display labels and context
 * windows) with the price table (which carries models not described by a
 * provider catalogue), deduplicates by model id, and marks the default and
 * recently used models.
 *
 * Each entry also carries the metadata the pickers and `models info` surface:
 * modalities (tools / vision), output limit, cached-input price, family,
 * thinking mode and the reasoning-effort variants the model accepts
 * (`--model <id>#<variant>`).
 */

import { PRICES, listModelAliases } from "./prices.js";
import { ANTHROPIC_CATALOGUE } from "../providers/anthropic-catalogue.js";
import { OPENAI_CATALOGUE } from "../providers/openai-catalogue.js";
import { GEMINI_CATALOGUE } from "../providers/gemini-catalogue.js";
import { NIM_CATALOGUE } from "../providers/nim-catalogue.js";
import { DEEPSEEK_CATALOGUE } from "../providers/deepseek-catalogue.js";
import { XAI_CATALOGUE } from "../providers/xai-catalogue.js";
import { GROQ_CATALOGUE } from "../providers/groq-catalogue.js";
import { MISTRAL_CATALOGUE } from "../providers/mistral-catalogue.js";
import { COHERE_CATALOGUE } from "../providers/cohere-catalogue.js";
import { CEREBRAS_CATALOGUE } from "../providers/cerebras-catalogue.js";
import { TOGETHER_CATALOGUE } from "../providers/together-catalogue.js";
import { PERPLEXITY_CATALOGUE } from "../providers/perplexity-catalogue.js";
import type { ModelDescriptor } from "../providers/catalogue.js";
import type { ModelChoice } from "./model-search.js";
import { readCachedCatalogueSync, type ModelsDevCatalog } from "./models-dev-sync.js";

const PROVIDER_CATALOGUES: Array<{
  provider: string;
  models: ModelDescriptor[];
}> = [
  { provider: "anthropic", models: ANTHROPIC_CATALOGUE },
  { provider: "openai", models: OPENAI_CATALOGUE },
  { provider: "gemini", models: GEMINI_CATALOGUE },
  { provider: "nvidia", models: NIM_CATALOGUE as unknown as ModelDescriptor[] },
  { provider: "deepseek", models: DEEPSEEK_CATALOGUE },
  { provider: "xai", models: XAI_CATALOGUE },
  { provider: "groq", models: GROQ_CATALOGUE },
  { provider: "mistral", models: MISTRAL_CATALOGUE },
  { provider: "cohere", models: COHERE_CATALOGUE },
  { provider: "cerebras", models: CEREBRAS_CATALOGUE },
  { provider: "together", models: TOGETHER_CATALOGUE },
  { provider: "perplexity", models: PERPLEXITY_CATALOGUE },
];

/** Reasoning-effort variants a model accepts via `--model <id>#<variant>`. */
export type ModelVariant = "off" | "low" | "medium" | "high";

export interface CatalogueModel extends ModelChoice {
  /** Variants accepted as `#<variant>` (built-in plus user-defined); empty when none. */
  variants: string[];
  thinkingMode?: ModelDescriptor["thinkingMode"];
  tools?: boolean;
  vision?: boolean;
  maxOutputTokens?: number;
  cachedInputPerM?: number;
  family?: string;
  /** Marked when the id is in the caller's favourites list. */
  favorite?: boolean;
}

export interface CatalogueOptions {
  defaultModel?: string;
  recentModels?: readonly string[];
  favorites?: readonly string[];
  /**
   * User-defined variant names per model id (or `provider/id`), merged after
   * the built-in variants from `thinkingMode`. Invalid names are ignored.
   */
  customVariants?: Readonly<Record<string, readonly string[]>>;
  /**
   * models.dev catalogue to merge in (defaults to the on-disk cache). Models
   * already described by a static catalogue or the price table keep their
   * entry; the rest are added so `dirgha models list` covers the breadth of
   * the models.dev providers (openrouter, stepfun, …).
   * Pass `null` to skip the merge entirely.
   */
  modelsDev?: ModelsDevCatalog | null;
}

const VARIANT_NAME = /^[a-z][a-z0-9_-]*$/i;

/** Built-in variants followed by any user-defined ones, lower-cased and unique. */
export function mergeVariantNames(
  base: readonly string[],
  custom: readonly string[] | undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...base, ...(custom ?? [])]) {
    if (typeof raw !== "string") continue;
    const name = raw.trim().toLowerCase();
    if (!name || !VARIANT_NAME.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function isFree(inputPerM: number, outputPerM: number): boolean {
  return inputPerM === 0 && outputPerM === 0;
}

/**
 * Effort variants for a model's thinking mode:
 *   none        — no reasoning knob
 *   opt-in      — reasoning can be turned off as well as dialled up
 *   default-on  — reasoning on by default; dialled down/up only
 *   always-on   — reasoning always on; dialled down/up only
 */
export function variantsForThinkingMode(
  mode: ModelDescriptor["thinkingMode"] | undefined,
): ModelVariant[] {
  if (!mode || mode === "none") return [];
  if (mode === "opt-in") return ["off", "low", "medium", "high"];
  return ["low", "medium", "high"];
}

export function buildModelCatalogue(opts: CatalogueOptions = {}): CatalogueModel[] {
  const byId = new Map<string, CatalogueModel>();
  for (const cat of PROVIDER_CATALOGUES) {
    for (const m of cat.models) {
      if (m.deprecated) continue;
      if (byId.has(m.id)) continue;
      const priceEntry = PRICES.find(
        (p) => p.provider === cat.provider && p.model === m.id,
      );
      const inputPerM = m.inputPerM ?? priceEntry?.inputPerM ?? 0;
      const outputPerM = m.outputPerM ?? priceEntry?.outputPerM ?? 0;
      byId.set(m.id, {
        id: m.id,
        provider: cat.provider,
        label: m.label,
        inputPerM,
        outputPerM,
        contextWindow: m.contextWindow,
        free: isFree(inputPerM, outputPerM),
        variants: variantsForThinkingMode(m.thinkingMode),
        thinkingMode: m.thinkingMode,
        tools: m.tools,
        vision: m.vision,
        maxOutputTokens: m.maxOutputTokens,
        cachedInputPerM: m.cachedInputPerM,
        family: m.family,
      });
    }
  }
  for (const p of PRICES) {
    if (byId.has(p.model)) continue;
    byId.set(p.model, {
      id: p.model,
      provider: p.provider,
      inputPerM: p.inputPerM,
      outputPerM: p.outputPerM,
      contextWindow: p.contextWindow,
      free: isFree(p.inputPerM, p.outputPerM),
      variants: [],
    });
  }
  const modelsDev = opts.modelsDev !== undefined ? opts.modelsDev : readCachedCatalogueSync();
  if (modelsDev) {
    for (const [providerId, provider] of Object.entries(modelsDev.providers)) {
      const models = Array.isArray(provider?.models) ? provider.models : [];
      for (const model of models) {
        if (!model?.id || byId.has(model.id)) continue;
        const inputPerM = model.cost?.inputPerM ?? 0;
        const outputPerM = model.cost?.outputPerM ?? 0;
        byId.set(model.id, {
          id: model.id,
          provider: providerId,
          label: model.name || model.id,
          inputPerM,
          outputPerM,
          contextWindow: model.contextWindow ?? 0,
          free: isFree(inputPerM, outputPerM),
          variants: [],
          tools: model.capabilities?.tools,
          vision: model.modalities?.input?.includes("image") ?? false,
          ...(model.maxOutput ? { maxOutputTokens: model.maxOutput } : {}),
          ...(model.cost?.cacheReadPerM !== undefined
            ? { cachedInputPerM: model.cost.cacheReadPerM }
            : {}),
        });
      }
    }
  }
  const out = [...byId.values()];
  const recent = new Set(opts.recentModels ?? []);
  const favorites = new Set(opts.favorites ?? []);
  const customVariants = opts.customVariants ?? {};
  for (const m of out) {
    const custom = customVariants[m.id] ?? customVariants[`${m.provider}/${m.id}`];
    if (custom && custom.length > 0) {
      m.variants = mergeVariantNames(m.variants, custom);
    }
    if (opts.defaultModel && m.id === opts.defaultModel) m.default = true;
    if (recent.has(m.id)) m.recent = true;
    if (favorites.has(m.id)) m.favorite = true;
  }
  return out;
}

/** Model ids and aliases offered by shell completion, sorted and unique. */
export function modelIdsForCompletion(): string[] {
  const ids = new Set<string>();
  for (const m of buildModelCatalogue()) ids.add(m.id);
  for (const a of listModelAliases()) ids.add(a.alias);
  return [...ids].sort((a, b) => a.localeCompare(b));
}
