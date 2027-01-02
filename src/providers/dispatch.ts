/**
 * Model identifier → provider id routing.
 *
 * Pure function. Adding a new provider here is a one-line change.
 * Model ids use provider-scoped prefixes (e.g., "anthropic/...",
 * "nvidia/..."); bare ids fall through to the catch-all rules at the
 * end.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { NIM_CATALOGUE, NIM_DEPRECATED } from "./nim-catalogue.js";
import { isEntryEnabled, isOpenAiCompatibleEntry, readProviderEntries } from "./custom-provider.js";

export type ProviderId =
  | "anthropic"
  | "openai"
  | "gemini"
  | "openrouter"
  | "nvidia"
  | "ollama"
  | "llamacpp"
  | "vllm"
  | "fireworks"
  | "deepseek"
  | "mistral"
  | "cohere"
  | "cerebras"
  | "together"
  | "perplexity"
  | "xai"
  | "groq"
  | "zai"
  | "machine1"
  | "cluster"
  | "dirgha"
  | "custom";

interface RoutingRule {
  match: (id: string) => boolean;
  provider: ProviderId;
}

// Specific model IDs that NVIDIA NIM serves — derived from the NIM_CATALOGUE
// so there is a single source of truth. Also include NIM-hosted models that
// are not in the main catalogue (legacy / provider-prefixed nvidia/* models).
const NVIDIA_NIM_MODELS = new Set<string>([
  // Catalogue models (primary list)
  ...NIM_CATALOGUE.map((m) => m.id),
  // Additional NIM-hosted models not in the NIM_CATALOGUE
  "nvidia/llama-3.1-nemotron-70b-instruct",
  "nvidia/nemotron-3-nano-30b-a3b",
  "nvidia/nemotron-3-super-120b-a12b",
  "mistralai/mistral-nemotron",
  "mistralai/devstral-2-123b-instruct-2512",
]);

// RULE ORDERING INVARIANTS (must be preserved — tested by dispatch.test.ts):
//   1. Exact native-ID prefix rules (claude-, gpt-, gemini-) come FIRST so
//      they never match via the catch-all OR rule.
//   2. Explicit vendor-prefix rules (deepseek-ai/, ollama/, fireworks/, etc.)
//      come BEFORE the NVIDIA NIM catalogue rule so user-chosen providers are
//      never hijacked by the catalogue.
//   3. The NIM catalogue rule (exact-set match against NVIDIA_NIM_MODELS)
//      comes BEFORE the catch-all because those catalogued model IDs would
//      otherwise fall through to OpenRouter.
//   4. Local/extra-provider explicit-prefix rules (ollama/, llamacpp/,
//      fireworks/, mistral/, cohere/, etc.) come AFTER NIM but BEFORE the
//      catch-all so users can explicitly pick these providers.
//   5. The catch-all (any `/` or `:free` suffix) MUST be last so it only
//      fires when no other rule has matched.
const RULES: RoutingRule[] = [
  // Native, no-prefix model IDs go to first-party APIs.
  { match: (id) => id.startsWith("claude-"), provider: "anthropic" },
  {
    match: (id) => id.startsWith("gpt-") || /^o[1-9](?:-.+)?$/i.test(id),
    provider: "openai",
  },
  { match: (id) => id.startsWith("gemini-"), provider: "gemini" },
  // Vendor-prefix explicit providers MUST come before the NIM catalogue
  // rule. When a user types "deepseek-ai/deepseek-v4-pro" they explicitly
  // chose native DeepSeek — the NIM catalogue should not hijack that.
  { match: (id) => id.startsWith("deepseek-ai/"), provider: "deepseek" },
  { match: (id) => id.startsWith("deepseek-native/"), provider: "deepseek" },
  // DeepSeek native API — bare canonical IDs.
  {
    match: (id) =>
      /^deepseek-(chat|reasoner|coder|v4-flash|v4-pro|r1|prover-v2)$/.test(id),
    provider: "deepseek",
  },
  // Specific NVIDIA NIM models — after explicit prefixes so vendor-prefix
  // deepseek/ai/, anthropic/, etc. are never hijacked by the NIM catalogue.
  { match: (id) => NVIDIA_NIM_MODELS.has(id), provider: "nvidia" },
  // Machine 1 — Dirgha's local industrial intelligence model.
  // Matches "machine1", "machine1:latest", and the explicit "machine1/" prefix.
  {
    match: (id) =>
      id === "machine1" ||
      id === "machine1:latest" ||
      id.startsWith("machine1/"),
    provider: "machine1",
  },
  // Local & explicit-prefix providers.
  {
    match: (id) => id.startsWith("cluster/") || id.startsWith("local/"),
    provider: "cluster",
  },
  { match: (id) => id.startsWith("ollama/"), provider: "ollama" },
  { match: (id) => id.startsWith("llamacpp/"), provider: "llamacpp" },
  { match: (id) => id.startsWith("vllm/"), provider: "vllm" },
  { match: (id) => id.startsWith("fireworks/"), provider: "fireworks" },
  // Fireworks native model ids use the `accounts/fireworks/models/...` form.
  {
    match: (id) => id.startsWith("accounts/fireworks/"),
    provider: "fireworks",
  },
  // Extra OpenAI-compat providers (1.10.1). These are explicit-prefix —
  // the user types `mistral/...`, `cohere/...`, etc. to dispatch here
  // rather than fall through to OpenRouter's catch-all. Lets users pick
  // the native API for lower latency / better quotas vs the OR mirror.
  { match: (id) => id.startsWith("mistral/"), provider: "mistral" },
  { match: (id) => id.startsWith("cohere/"), provider: "cohere" },
  { match: (id) => id.startsWith("cerebras/"), provider: "cerebras" },
  {
    match: (id) => id.startsWith("together/") || id.startsWith("togetherai/"),
    provider: "together",
  },
  { match: (id) => id.startsWith("perplexity/"), provider: "perplexity" },
  {
    match: (id) =>
      id.startsWith("xai/") || id.startsWith("x-ai/") || /^grok-/i.test(id),
    provider: "xai",
  },
  { match: (id) => id.startsWith("groq/"), provider: "groq" },
  // `:free` is an OpenRouter-only suffix: z-ai/*:free must fall through to
  // the OpenRouter catch-all instead of the native Z.AI API.
  {
    match: (id) =>
      !id.endsWith(":free") &&
      (id.startsWith("zai/") || id.startsWith("z-ai/") || id.startsWith("glm/")),
    provider: "zai",
  },
  // deepseek/ prefix → native DeepSeek API (not OpenRouter)
  { match: (id) => id.startsWith("deepseek/"), provider: "deepseek" },
  // dirgha/ prefix → Dirgha gateway (proxies to OpenRouter with auth token)
  { match: (id) => id.startsWith("dirgha/"), provider: "dirgha" },
  // custom/ prefix (or bare "custom" with CUSTOM_MODEL) → generic
  // OpenAI-compatible endpoint configured by CUSTOM_BASE_URL / CUSTOM_API_KEY.
  { match: (id) => id === "custom" || id.startsWith("custom/"), provider: "custom" },
  // openrouter/ prefix → explicit OpenRouter routing
  { match: (id) => id.startsWith("openrouter/"), provider: "openrouter" },
  // Catch-all: any vendor-prefixed slug or `:free` variant goes via
  // OpenRouter (anthropic/, openai/, google/, moonshotai/,
  // minimax/, qwen/, tencent/, z-ai/, inclusionai/, etc.).
  {
    match: (id) => id.includes("/") || id.endsWith(":free"),
    provider: "openrouter",
  },
];

export class ModelRetiredError extends Error {
  readonly code = "MODEL_RETIRED";

  constructor(readonly modelId: string, readonly provider: ProviderId, liveIds: string[] = []) {
    const example = liveIds.length > 0 ? ` Live ids include: ${liveIds.slice(0, 3).join(", ")}.` : "";
    super(`Model "${modelId}" is no longer served by ${provider} (retired). Run \`dirgha models refresh\` and choose a current model id.${example}`);
    this.name = "ModelRetiredError";
  }
}

export interface RouteModelOptions {
  /** Explicit model → provider map; beats the heuristic rules. */
  modelMap?: Record<string, ProviderId>;
  /** Additional live NVIDIA NIM model ids. */
  nvidiaModels?: Iterable<string>;
  /** Extra ids to reject with a clear retired-model error. */
  retiredModels?: Iterable<string>;
  /** Read the cached live model catalogue (default true). */
  useLiveCatalogue?: boolean;
  /** Read the shared provider config for explicit model routes (default true). */
  useSharedConfig?: boolean;
}

/** Live NIM ids from the cache `dirgha models refresh` writes. */
function liveNimIds(): Set<string> {
  const ids = new Set<string>();
  try {
    const path = process.env.DIRGHA_MODELS_CACHE?.trim() || join(homedir(), ".dirgha", "models-cache.json");
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { providers?: unknown; models?: unknown };
    for (const provider of Array.isArray(parsed.providers) ? parsed.providers : []) {
      const p = provider as { name?: string; baseUrl?: string; models?: unknown[] };
      if (p.name !== "nvidia" && !(p.baseUrl ?? "").includes("integrate.api.nvidia.com")) continue;
      for (const id of p.models ?? []) if (typeof id === "string" && id) ids.add(id);
    }
    for (const model of Array.isArray(parsed.models) ? parsed.models : []) {
      const m = model as { provider?: string; id?: string };
      if (m.provider === "nvidia" && m.id) ids.add(m.id);
    }
  } catch {
    // No cache yet — fall back to the static catalogue.
  }
  return ids;
}

function sharedModelRouteMap(): Record<string, ProviderId> {
  const map: Record<string, ProviderId> = {};
  for (const entry of readProviderEntries()) {
    // Only enabled OpenAI-compatible entries declare routes here. A native
    // adapter (for example `adapter: "anthropic"`) never speaks this transport
    // and must not hijack vendor-prefixed slugs such as `anthropic/claude-...`.
    if (!isKnownProvider(entry.id) || !isEntryEnabled(entry) || !isOpenAiCompatibleEntry(entry)) {
      continue;
    }
    for (const id of [entry.defaultModel, ...(entry.models ?? [])]) {
      if (id && !map[id]) map[id] = entry.id;
    }
  }
  return map;
}

export function routeModel(
  modelId: string,
  options: RouteModelOptions = {},
): ProviderId {
  const liveNim = new Set<string>(options.nvidiaModels ?? []);
  if (options.useLiveCatalogue !== false) for (const id of liveNimIds()) liveNim.add(id);

  // Explicit routes win over every heuristic, including retirement: a model
  // the user mapped to a provider is theirs to route.
  const explicit: Record<string, ProviderId> = {
    ...(options.useSharedConfig !== false ? sharedModelRouteMap() : {}),
    ...(options.modelMap ?? {}),
  };
  if (explicit[modelId]) return explicit[modelId];

  const retired = new Set<string>(NIM_DEPRECATED);
  for (const id of options.retiredModels ?? []) retired.add(id);
  if (liveNim.size > 0) for (const entry of NIM_CATALOGUE) if (!liveNim.has(entry.id)) retired.add(entry.id);
  if (retired.has(modelId)) throw new ModelRetiredError(modelId, "nvidia", [...liveNim]);

  if (!modelId.endsWith(":free")) {
    if (modelId.startsWith("nvidia/")) return "nvidia";
    if (liveNim.has(modelId)) return "nvidia";
  }

  for (const rule of RULES) {
    if (rule.match(modelId)) return rule.provider;
  }
  throw new Error(
    `No provider configured for model "${modelId}". Add a routing rule in providers/dispatch.ts.`,
  );
}

export function resolveModelForDispatch(modelId: string): string {
  return modelId;
}

export function isKnownProvider(id: string): id is ProviderId {
  return (
    id === "anthropic" ||
    id === "openai" ||
    id === "gemini" ||
    id === "openrouter" ||
    id === "nvidia" ||
    id === "ollama" ||
    id === "llamacpp" ||
    id === "fireworks" ||
    id === "deepseek" ||
    id === "mistral" ||
    id === "cohere" ||
    id === "cerebras" ||
    id === "together" ||
    id === "perplexity" ||
    id === "xai" ||
    id === "groq" ||
    id === "zai" ||
    id === "machine1" ||
    id === "cluster" ||
    id === "dirgha" ||
    id === "custom"
  );
}
