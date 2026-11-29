/** Free hosted model allowlist. Server-key calls can never spend paid credits. */

export const FREE_MODELS = [
  "nvidia/nemotron-3.5-lightning:free",
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
] as const;

export const DEFAULT_MODEL = process.env.OPENROUTER_DEFAULT_MODEL?.trim() || FREE_MODELS[0];
export const FALLBACK_MODEL = process.env.OPENROUTER_FALLBACK_MODEL?.trim() || FREE_MODELS[1];

/** Clamp any requested model to the free allowlist when using the server key. */
export function freeModelOrDefault(requested: string | undefined): string {
  return requested && (FREE_MODELS as readonly string[]).includes(requested) ? requested : DEFAULT_MODEL;
}
