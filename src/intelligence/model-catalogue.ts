/**
 * Unified model catalogue for selection surfaces.
 *
 * Merges the per-provider catalogues (which carry display labels and context
 * windows) with the price table (which carries models not described by a
 * provider catalogue), deduplicates by model id, and marks the default and
 * recently used models.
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

export interface CatalogueOptions {
  defaultModel?: string;
  recentModels?: readonly string[];
}

function isFree(inputPerM: number, outputPerM: number): boolean {
  return inputPerM === 0 && outputPerM === 0;
}

export function buildModelCatalogue(opts: CatalogueOptions = {}): ModelChoice[] {
  const byId = new Map<string, ModelChoice>();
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
    });
  }
  const out = [...byId.values()];
  const recent = new Set(opts.recentModels ?? []);
  for (const m of out) {
    if (opts.defaultModel && m.id === opts.defaultModel) m.default = true;
    if (recent.has(m.id)) m.recent = true;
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
