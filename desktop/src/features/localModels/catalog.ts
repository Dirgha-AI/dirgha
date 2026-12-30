/**
 * Curated local models for the desktop picker.
 *
 * Sizes and the "verified with Dirgha's tool surface" notes come from
 * `docs/local-models.md`; the RAM/VRAM floors are the practical headroom a
 * quantized model needs beside the OS, the desktop app and its KV cache.
 * The catalog is deliberately small: a short list a person can read beats a
 * 200-row registry, and every entry here is one the CLI docs already recommend.
 */

export type LocalModelTier = "small" | "balanced" | "strong" | "frontier";

export interface LocalModelSpec {
  /** Ollama model id (`ollama pull <id>`). */
  id: string;
  label: string;
  /** Download size in GB (decimal, as Ollama reports it). */
  sizeGb: number;
  /** Minimum total RAM to run on CPU at all. */
  minRamMb: number;
  /** Total RAM that runs the model comfortably. */
  recommendedRamMb: number;
  /** GPU VRAM that holds the whole model, when a discrete GPU is present. */
  minVramMb: number;
  tier: LocalModelTier;
  toolUse: "reliable" | "strong" | "best";
  /** The docs' pick for its tier; breaks ties between equally good fits. */
  preferred: boolean;
  note: string;
}

export const LOCAL_MODEL_CATALOG: readonly LocalModelSpec[] = [
  {
    id: "llama3.2:3b",
    label: "Llama 3.2 3B",
    sizeGb: 2.0,
    minRamMb: 8192,
    recommendedRamMb: 8192,
    minVramMb: 4096,
    tier: "small",
    toolUse: "reliable",
    preferred: true,
    note: "Smallest model that still handles tool calls reliably.",
  },
  {
    id: "deepseek-coder:6.7b",
    label: "DeepSeek Coder 6.7B",
    sizeGb: 3.8,
    minRamMb: 12288,
    recommendedRamMb: 16384,
    minVramMb: 8192,
    tier: "balanced",
    toolUse: "strong",
    preferred: false,
    note: "Strong at refactors and diff-style edits.",
  },
  {
    id: "qwen2.5-coder:7b",
    label: "Qwen2.5 Coder 7B",
    sizeGb: 4.7,
    minRamMb: 12288,
    recommendedRamMb: 16384,
    minVramMb: 8192,
    tier: "balanced",
    toolUse: "strong",
    preferred: true,
    note: "Coding-tuned; the standout small open-weight model for tool use.",
  },
  {
    id: "qwen2.5:14b",
    label: "Qwen2.5 14B",
    sizeGb: 9.0,
    minRamMb: 16384,
    recommendedRamMb: 24576,
    minVramMb: 12288,
    tier: "strong",
    toolUse: "strong",
    preferred: false,
    note: "Closest small model to frontier quality; needs 16 GB RAM.",
  },
  {
    id: "llama3.3:70b",
    label: "Llama 3.3 70B",
    sizeGb: 42.0,
    minRamMb: 65536,
    recommendedRamMb: 65536,
    minVramMb: 48000,
    tier: "frontier",
    toolUse: "best",
    preferred: false,
    note: "Frontier-adjacent; needs a workstation or a 48 GB GPU.",
  },
] as const;

const TIER_RANK: Record<LocalModelTier, number> = {
  small: 0,
  balanced: 1,
  strong: 2,
  frontier: 3,
};

export function tierRank(tier: LocalModelTier): number {
  return TIER_RANK[tier];
}

/** Catalog entry for an installed model id (`qwen2.5-coder:7b` or a variant tag). */
export function findCatalogModel(
  modelId: string,
  catalog: readonly LocalModelSpec[] = LOCAL_MODEL_CATALOG,
): LocalModelSpec | null {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return null;
  const exact = catalog.find((spec) => spec.id.toLowerCase() === normalized);
  if (exact) return exact;
  // llama.cpp and LM Studio serve ids like `qwen2.5-coder-7b-instruct` or
  // `llama-3.2-3b-instruct`; compare the alphanumeric skeleton so separators
  // and a trailing variant suffix do not hide the catalog entry.
  const skeleton = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = skeleton(normalized);
  return (
    catalog.find((spec) => {
      const candidate = skeleton(spec.id);
      return candidate.length > 0 && wanted.startsWith(candidate);
    }) ?? null
  );
}

/** True when an installed Ollama model id satisfies a catalog entry. */
export function installedModelMatches(
  installedId: string,
  spec: LocalModelSpec,
): boolean {
  const installed = installedId.trim().toLowerCase();
  const wanted = spec.id.toLowerCase();
  if (installed === wanted) return true;
  const [wantedName, wantedTag] = wanted.split(":");
  const [installedName, installedTag] = installed.split(":");
  if (installedName !== wantedName) return false;
  if (!wantedTag) return true;
  return installedTag === wantedTag || installedTag.startsWith(`${wantedTag}-`);
}
