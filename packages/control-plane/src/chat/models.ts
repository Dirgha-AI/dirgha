/** Free hosted model allowlist. Server-key calls can never spend paid credits. */

export const FREE_MODELS = [
  "nvidia/nemotron-3.5-lightning:free",
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
] as const;

export function isFreeModel(id: string | undefined): boolean {
  return Boolean(id && (FREE_MODELS as readonly string[]).includes(id));
}

/**
 * An env override is only honoured when it names a model that is actually in
 * the callable free allowlist. An unrecognised ID used to be forwarded to
 * OpenRouter as-is, producing a 404 after the SSE stream had already opened.
 */
function configuredFreeModel(value: string | undefined, fallback: (typeof FREE_MODELS)[number]): string {
  const candidate = value?.trim();
  return isFreeModel(candidate) ? (candidate as string) : fallback;
}

export const DEFAULT_MODEL = configuredFreeModel(process.env.OPENROUTER_DEFAULT_MODEL, FREE_MODELS[0]);
export const FALLBACK_MODEL = configuredFreeModel(process.env.OPENROUTER_FALLBACK_MODEL, FREE_MODELS[1]);

/** Clamp any requested model to the free allowlist when using the server key. */
export function freeModelOrDefault(requested: string | undefined): string {
  return isFreeModel(requested) ? (requested as string) : DEFAULT_MODEL;
}
