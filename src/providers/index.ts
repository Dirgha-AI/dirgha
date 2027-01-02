/**
 * Provider registry + factory.
 *
 * Given a model id, returns the correct configured Provider. Providers
 * are lazy-constructed; missing API keys surface only on first use.
 */

import type { Provider, ProviderConfig } from "./iface.js";
import { ProviderError } from "./iface.js";
import { routeModel, type ProviderId } from "./dispatch.js";
import { NvidiaProvider } from "./nvidia.js";
import { OpenRouterProvider } from "./openrouter.js";
import { OpenAIProvider } from "./openai.js";
import { AnthropicProvider } from "./anthropic.js";
import { GeminiProvider } from "./gemini.js";
import { OllamaProvider } from "./ollama.js";
import { LlamaCppProvider } from "./llamacpp.js";
import { VllmProvider } from "./vllm.js";
import { Machine1Provider } from "./machine1.js";
import { DirghaProvider } from "./dirgha.js";
import { FireworksProvider } from "./fireworks.js";
import { DeepSeekProvider } from "./deepseek.js";
import { ClusterProvider } from "./cluster.js";
import {
  MistralProvider,
  CohereProvider,
  CerebrasProvider,
  TogetherProvider,
  PerplexityProvider,
  XaiProvider,
  GroqProvider,
  ZaiProvider,
} from "./extra-providers.js";
import { withRateLimit, type RateLimitOptions } from "./rate-limiter.js";
import { CUSTOM_PROVIDERS, CustomProvider, sharedProviderCredential, sharedProviderEntry } from "./custom-provider.js";
export type { CustomProviderEntry } from "./custom-provider.js";
export { CUSTOM_PROVIDERS };

export * from "./iface.js";
export * from "./dispatch.js";
export { NvidiaProvider } from "./nvidia.js";
export { OpenRouterProvider } from "./openrouter.js";
export { OpenAIProvider } from "./openai.js";
export { AnthropicProvider } from "./anthropic.js";
export { GeminiProvider } from "./gemini.js";
export { OllamaProvider } from "./ollama.js";
export { LlamaCppProvider } from "./llamacpp.js";
export { VllmProvider, normalizeVllmBaseUrl } from "./vllm.js";
export { Machine1Provider } from "./machine1.js";
export { ClusterProvider } from "./cluster.js";
export { FireworksProvider } from "./fireworks.js";
export { DeepSeekProvider } from "./deepseek.js";
export { DirghaProvider } from "./dirgha.js";

export interface ProviderRegistryConfig {
  /**
   * Default request timeout in milliseconds applied to every provider whose
   * own config does not set `timeoutMs`. Set from `--provider-timeout-ms`,
   * `DIRGHA_PROVIDER_TIMEOUT_MS`, or `config.providerTimeoutMs`.
   */
  timeoutMs?: number;
  nvidia?: ProviderConfig;
  openrouter?: ProviderConfig & { appName?: string; appUrl?: string };
  openai?: ProviderConfig & { organization?: string };
  anthropic?: ProviderConfig & { version?: string };
  gemini?: ProviderConfig;
  ollama?: ProviderConfig;
  llamacpp?: ProviderConfig;
  vllm?: ProviderConfig;
  fireworks?: ProviderConfig;
  deepseek?: ProviderConfig;
  mistral?: ProviderConfig;
  cohere?: ProviderConfig;
  cerebras?: ProviderConfig;
  together?: ProviderConfig;
  perplexity?: ProviderConfig;
  xai?: ProviderConfig;
  groq?: ProviderConfig;
  zai?: ProviderConfig;
  machine1?: ProviderConfig;
  cluster?: ProviderConfig;
  dirgha?: ProviderConfig;
  custom?: ProviderConfig;
  rateLimit?: RateLimitOptions;
}

export class ProviderRegistry {
  private cache = new Map<ProviderId, Provider>();
  /** Timestamp in ms (performance.now) when each provider was cached. */
  private cacheTime = new Map<ProviderId, number>();
  /** Invalidate cached providers older than this many ms (30 min). */
  private static readonly CACHE_TTL_MS = 30 * 60 * 1000;

  constructor(private config: ProviderRegistryConfig = {}) {}

  /** Force-evict a cached provider so the next call to forModel
   *  re-constructs it with the latest config. Call this after updating
   *  API keys or other provider settings mid-session. */
  invalidate(providerId: ProviderId): void {
    this.cache.delete(providerId);
    this.cacheTime.delete(providerId);
  }

  /** Evict all cached providers (e.g. after bulk config reload). */
  invalidateAll(): void {
    this.cache.clear();
    this.cacheTime.clear();
  }

  forModel(modelId: string): Provider {
    // Custom providers: keyed by prefix "<customId>/" — check before built-in routing.
    const slash = modelId.indexOf("/");
    if (slash !== -1) {
      const prefix = modelId.slice(0, slash);
      const custom = CUSTOM_PROVIDERS.get(prefix);
      if (custom)
        return custom instanceof CustomProvider
          ? custom.withDefaultTimeout(this.config.timeoutMs)
          : custom;
    }
    for (const custom of CUSTOM_PROVIDERS.values()) {
      if (
        custom.entry.defaultModel === modelId ||
        custom.entry.models?.includes(modelId)
      ) {
        return custom instanceof CustomProvider
          ? custom.withDefaultTimeout(this.config.timeoutMs)
          : custom;
      }
    }
    let id = routeModel(modelId);
    // A shared Desktop entry supplies this provider's base URL together with
    // its key: the key belongs to that host and must never be sent to the
    // built-in default endpoint.
    const sharedEntry = sharedProviderEntry(id);
    const sharedKey = sharedProviderCredential(id);
    this.applySharedOverride(id, {
      baseUrl: sharedEntry?.baseUrl?.trim() || undefined,
      apiKey: sharedKey,
    });
    // `deepseek/<model>` is also an OpenRouter model id. Without a native
    // DeepSeek key, fall back to OpenRouter when that key is configured
    // instead of failing on the missing native credential.
    if (
      id === "deepseek" &&
      modelId.startsWith("deepseek/") &&
      !(this.config.deepseek?.apiKey ?? process.env.DEEPSEEK_API_KEY ?? "").trim() &&
      (this.config.openrouter?.apiKey ?? process.env.OPENROUTER_API_KEY ?? "").trim()
    ) {
      id = "openrouter";
    }
    const cached = this.cache.get(id);
    if (cached) {
      const cachedAt = this.cacheTime.get(id);
      if (cachedAt !== undefined) {
        const ageMs = performance.now() - cachedAt;
        if (ageMs < ProviderRegistry.CACHE_TTL_MS) return cached;
        // Entry expired — fall through to re-construct below.
      }
    }
    const provider = this.maybeRateLimit(this.construct(id, this.sharedApplied.get(id)));
    this.cache.set(id, provider);
    this.cacheTime.set(id, performance.now());
    return provider;
  }

  /** Shared-config override applied to a built-in provider (stored per provider). */
  private sharedApplied = new Map<ProviderId, SharedProviderOverride>();

  /**
   * Record the shared-file override for a provider and drop its cached
   * instance when the override changed (so a rotated key takes effect).
   */
  private applySharedOverride(providerId: ProviderId, override: SharedProviderOverride): void {
    const fingerprint = `${override.baseUrl ?? ""}\u0000${override.apiKey ?? ""}`;
    const previous = this.sharedApplied.get(providerId);
    const previousFingerprint = previous
      ? `${previous.baseUrl ?? ""}\u0000${previous.apiKey ?? ""}`
      : "";
    if (previous && previousFingerprint === fingerprint) return;
    if (!previous && !override.baseUrl && !override.apiKey) return;
    this.sharedApplied.set(providerId, override);
    this.cache.delete(providerId);
    this.cacheTime.delete(providerId);
  }

  private mergedConfig<T extends ProviderConfig>(base: T | undefined, shared: SharedProviderOverride): T {
    const merged = { ...(base ?? {}) } as T;
    if (shared.baseUrl) {
      merged.baseUrl = shared.baseUrl;
      // The built-in env variable belongs to the built-in host, not this URL.
      merged.apiKey = shared.apiKey ?? "";
    } else if (shared.apiKey && !(merged.apiKey ?? "").trim()) {
      merged.apiKey = shared.apiKey;
    }
    return this.withDefaultTimeout(merged);
  }

  private maybeRateLimit(provider: Provider): Provider {
    // Known limitation: rateLimit config is captured at Registry
    // construction time. There is no way to add rate limiting
    // mid-session without reconstructing the full Registry.
    if (!this.config.rateLimit) return provider;
    return withRateLimit(provider, this.config.rateLimit);
  }

  private withDefaultTimeout<T extends ProviderConfig>(config: T): T {
    if (this.config.timeoutMs === undefined || config.timeoutMs !== undefined) {
      return config;
    }
    return { ...config, timeoutMs: this.config.timeoutMs };
  }

  private construct(id: ProviderId, shared: SharedProviderOverride = {}): Provider {
    switch (id) {
      case "nvidia":
        return new NvidiaProvider(this.mergedConfig(this.config.nvidia, shared));
      case "openrouter":
        return new OpenRouterProvider(
          this.mergedConfig(this.config.openrouter, shared),
        );
      case "openai":
        return new OpenAIProvider(this.mergedConfig(this.config.openai, shared));
      case "anthropic":
        return new AnthropicProvider(this.mergedConfig(this.config.anthropic, shared));
      case "gemini":
        return new GeminiProvider(this.mergedConfig(this.config.gemini, shared));
      case "ollama":
        return new OllamaProvider(this.mergedConfig(this.config.ollama, shared));
      case "llamacpp":
        return new LlamaCppProvider(this.mergedConfig(this.config.llamacpp, shared));
      case "vllm":
        return new VllmProvider(this.mergedConfig(this.config.vllm, shared));
      case "fireworks":
        return new FireworksProvider(this.mergedConfig(this.config.fireworks, shared));
      case "deepseek":
        return new DeepSeekProvider(this.mergedConfig(this.config.deepseek, shared));
      case "mistral":
        return new MistralProvider(this.mergedConfig(this.config.mistral, shared));
      case "cohere":
        return new CohereProvider(this.mergedConfig(this.config.cohere, shared));
      case "cerebras":
        return new CerebrasProvider(this.mergedConfig(this.config.cerebras, shared));
      case "together":
        return new TogetherProvider(this.mergedConfig(this.config.together, shared));
      case "perplexity":
        return new PerplexityProvider(this.mergedConfig(this.config.perplexity, shared));
      case "xai":
        return new XaiProvider(this.mergedConfig(this.config.xai, shared));
      case "groq":
        return new GroqProvider(this.mergedConfig(this.config.groq, shared));
      case "zai":
        return new ZaiProvider(this.mergedConfig(this.config.zai, shared));
      case "machine1":
        return new Machine1Provider(this.mergedConfig(this.config.machine1, shared));
      case "cluster":
        return new ClusterProvider(this.mergedConfig(this.config.cluster, shared));
      case "dirgha":
        return new DirghaProvider(this.mergedConfig(this.config.dirgha, shared));
      case "custom": {
        const cfg = this.mergedConfig(this.config.custom, shared);
        const baseUrl = (cfg.baseUrl ?? process.env.CUSTOM_BASE_URL ?? "").trim();
        if (!baseUrl) {
          throw new ProviderError(
            "CUSTOM_BASE_URL is required for the custom provider (OpenAI-compatible base URL, e.g. https://host/v1)",
            "custom",
          );
        }
        return new CustomProvider({
          id: "custom",
          label: "Custom (OpenAI-compatible)",
          baseUrl,
          apiKey: cfg.apiKey ?? process.env.CUSTOM_API_KEY ?? "",
          ...(process.env.CUSTOM_MODEL?.trim()
            ? { defaultModel: process.env.CUSTOM_MODEL.trim() }
            : {}),
          ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}),
        });
      }
    }
  }
}

export interface SharedProviderOverride {
  /** Base URL from the shared provider entry; the shared key belongs to it. */
  baseUrl?: string;
  /** Credential from the environment (env beats saved) or the shared entry. */
  apiKey?: string;
}
