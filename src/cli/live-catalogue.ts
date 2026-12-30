/**
 * Live provider catalogue validation for onboarding defaults.
 *
 * Onboarding picks a default model for the provider whose key was just
 * stored. Static defaults can go stale (a provider retires a free model), so
 * for OpenRouter the candidate is checked against the live `/models` endpoint
 * and replaced with a verified live free model when it is gone. Every failure
 * path is non-fatal: an unreachable catalogue keeps the static default.
 */

import { PRICES } from "../intelligence/prices.js";
import { isOfflineMode } from "../providers/offline.js";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

// Preference order for live free models on OpenRouter. Every id here was
// verified live against https://openrouter.ai/api/v1/models on 2026-12-27.
export const OPENROUTER_FREE_PREFERENCE: readonly string[] = [
  "nvidia/nemotron-3.5-lightning:free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  "google/gemma-4-26b-a4b-it:free",
  "google/gemma-4-31b-it:free",
];

export interface LiveModelValidation {
  model: string;
  /** True when the live catalogue was reached and a live model was chosen. */
  validated: boolean;
  /** True when the candidate was unavailable and a different live model was chosen. */
  adjusted: boolean;
  liveCount?: number;
  reason?: string;
}

/**
 * Choose the model to use from a live OpenRouter id list. Keeps the candidate
 * when it is live; otherwise prefers a verified live free model, then any
 * live free model in the local catalogue, then any live catalogue model.
 */
export function pickLiveOpenRouterModel(
  liveIds: readonly string[],
  candidate: string,
  catalogueIds: readonly string[] = [],
): string | null {
  const live = new Set(liveIds);
  if (live.has(candidate)) return candidate;
  for (const id of OPENROUTER_FREE_PREFERENCE) {
    if (live.has(id)) return id;
  }
  for (const id of catalogueIds) {
    if (id.endsWith(":free") && live.has(id)) return id;
  }
  for (const id of catalogueIds) {
    if (live.has(id)) return id;
  }
  return null;
}

export async function validateOpenRouterDefault(opts: {
  candidate: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  catalogueIds?: readonly string[];
}): Promise<LiveModelValidation> {
  const env = opts.env ?? process.env;
  const fallback: LiveModelValidation = {
    model: opts.candidate,
    validated: false,
    adjusted: false,
  };
  if (isOfflineMode(env)) return { ...fallback, reason: "offline" };
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ...fallback, reason: "fetch unavailable" };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<LiveModelValidation>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ...fallback, reason: "timeout" });
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }, opts.timeoutMs ?? 4000);
    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
  });

  const probe = (async (): Promise<LiveModelValidation> => {
    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
      const res = await fetchImpl(OPENROUTER_MODELS_URL, {
        headers,
        signal: controller.signal,
      });
      if (!res.ok) return { ...fallback, reason: `HTTP ${res.status}` };
      const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
      const liveIds = Array.isArray(body.data)
        ? body.data
            .map((m) => m?.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
      if (liveIds.length === 0) return { ...fallback, reason: "empty catalogue" };
      const catalogueIds =
        opts.catalogueIds ??
        PRICES.filter((p) => p.provider === "openrouter" && !p.retired).map(
          (p) => p.model,
        );
      const picked = pickLiveOpenRouterModel(liveIds, opts.candidate, catalogueIds);
      if (!picked) return { ...fallback, reason: "no live match" };
      return {
        model: picked,
        validated: true,
        adjusted: picked !== opts.candidate,
        liveCount: liveIds.length,
      };
    } catch (err) {
      return {
        ...fallback,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  })();

  try {
    return await Promise.race([probe, timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }
}
