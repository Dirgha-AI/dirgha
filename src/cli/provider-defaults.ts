/**
 * Provider-aware default model resolution.
 *
 * The built-in default model belongs to DeepSeek. A user who stored a key
 * for a different provider (for example `dirgha keys set OPENROUTER_API_KEY`)
 * has not chosen a model, so resolving the built-in default would fail on a
 * missing DEEPSEEK_API_KEY. When no model is configured explicitly, resolve
 * the default from the authenticated provider instead.
 *
 * Pure and dependency-light so `config.ts` can import it without pulling in
 * the TUI or keystore graphs.
 */

import { listEnvVars } from "../auth/providers.js";

export const BUILTIN_DEFAULT_MODEL = "deepseek-ai/deepseek-v4-flash";

// Provider-specific reliable default models. Every id below is an active
// entry in `src/intelligence/prices.ts` — no speculative `gpt-5-*` ids.
// OPENROUTER_API_KEY points at a free model verified live against
// https://openrouter.ai/api/v1/models on 2026-12-27.
export const PROVIDER_DEFAULTS: Record<string, string> = {
  NVIDIA_API_KEY: "moonshotai/kimi-k2.6",
  OPENROUTER_API_KEY: "nvidia/nemotron-3.5-lightning:free",
  DEEPSEEK_API_KEY: "deepseek-v4-pro",
  ANTHROPIC_API_KEY: "claude-sonnet-4-6",
  OPENAI_API_KEY: "gpt-4o-mini",
  GEMINI_API_KEY: "gemini-2.5-flash",
  FIREWORKS_API_KEY: "accounts/fireworks/models/kimi-k2p5",
  GROQ_API_KEY: "groq/llama-3.3-70b-versatile",
  MISTRAL_API_KEY: "mistral/mistral-large-latest",
  COHERE_API_KEY: "cohere/command-a-03-2025",
  CEREBRAS_API_KEY: "cerebras/qwen-3-coder-480b",
  PERPLEXITY_API_KEY: "perplexity/sonar",
  XAI_API_KEY: "grok-4",
  ZAI_API_KEY: "zai/glm-4.6",
};

// Priority order when several provider keys are present. DeepSeek keeps the
// built-in default; OpenRouter is the documented first-run provider; the rest
// follow the PROVIDER_DEFAULTS declaration order.
const DEFAULT_PROVIDER_ENV_ORDER: readonly string[] = [
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  ...Object.keys(PROVIDER_DEFAULTS).filter(
    (envVar) => envVar !== "DEEPSEEK_API_KEY" && envVar !== "OPENROUTER_API_KEY",
  ),
];

function hasValue(env: NodeJS.ProcessEnv, envVar: string): boolean {
  const value = env[envVar];
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Provider env vars that hold a non-empty value, in priority order. Includes
 * every provider the registry knows about (so the error hint can name keys
 * that have no default model yet).
 */
export function authenticatedProviderEnvs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const ordered: string[] = [];
  for (const envVar of [...DEFAULT_PROVIDER_ENV_ORDER, ...listEnvVars()]) {
    if (ordered.includes(envVar)) continue;
    if (hasValue(env, envVar)) ordered.push(envVar);
  }
  return ordered;
}

/**
 * Resolve the default model from the authenticated provider.
 *
 * - DEEPSEEK_API_KEY present → the built-in default (unchanged behaviour).
 * - Otherwise the first authenticated provider with a known default wins.
 * - No provider key → the built-in default (the caller's error path stays
 *   the same for a fresh, unconfigured install).
 */
export function resolveDefaultModel(
  env: NodeJS.ProcessEnv = process.env,
): string {
  for (const envVar of DEFAULT_PROVIDER_ENV_ORDER) {
    if (!hasValue(env, envVar)) continue;
    if (envVar === "DEEPSEEK_API_KEY") return BUILTIN_DEFAULT_MODEL;
    return PROVIDER_DEFAULTS[envVar] ?? BUILTIN_DEFAULT_MODEL;
  }
  return BUILTIN_DEFAULT_MODEL;
}

/**
 * Append the stored keys and a ready-to-run `-m` hint to a missing-key
 * ProviderError message. Messages that are not missing-key errors, and calls
 * with no stored provider key, pass through unchanged.
 */
export function enrichProviderKeyError(
  message: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!/_API_KEY is required/.test(message)) return message;
  const stored = authenticatedProviderEnvs(env);
  if (stored.length === 0) return message;
  const suggestion = resolveDefaultModel(env);
  const suggestionUsable =
    suggestion !== BUILTIN_DEFAULT_MODEL || hasValue(env, "DEEPSEEK_API_KEY");
  const hint = suggestionUsable
    ? `Try: -m ${suggestion} (or \`dirgha models default ${suggestion}\`).`
    : "Pass -m <model-id> for a provider you have a key for.";
  return `${message} Stored keys: ${stored.join(", ")}. ${hint}`;
}
