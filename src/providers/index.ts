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
import { CUSTOM_PROVIDERS, CustomProvider } from "./custom-provider.js";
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
    let id = routeModel(modelId);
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
    const provider = this.maybeRateLimit(this.construct(id));
    this.cache.set(id, provider);
    this.cacheTime.set(id, performance.now());
    return provider;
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

  private construct(id: ProviderId): Provider {
    switch (id) {
      case "nvidia":
        return new NvidiaProvider(this.withDefaultTimeout(this.config.nvidia ?? {}));
      case "openrouter":
        return new OpenRouterProvider(
          this.withDefaultTimeout(this.config.openrouter ?? {}),
        );
      case "openai":
        return new OpenAIProvider(this.withDefaultTimeout(this.config.openai ?? {}));
      case "anthropic":
        return new AnthropicProvider(this.withDefaultTimeout(this.config.anthropic ?? {}));
      case "gemini":
        return new GeminiProvider(this.withDefaultTimeout(this.config.gemini ?? {}));
      case "ollama":
        return new OllamaProvider(this.withDefaultTimeout(this.config.ollama ?? {}));
      case "llamacpp":
        return new LlamaCppProvider(this.withDefaultTimeout(this.config.llamacpp ?? {}));
      case "vllm":
        return new VllmProvider(this.withDefaultTimeout(this.config.vllm ?? {}));
      case "fireworks":
        return new FireworksProvider(this.withDefaultTimeout(this.config.fireworks ?? {}));
      case "deepseek":
        return new DeepSeekProvider(this.withDefaultTimeout(this.config.deepseek ?? {}));
      case "mistral":
        return new MistralProvider(this.withDefaultTimeout(this.config.mistral ?? {}));
      case "cohere":
        return new CohereProvider(this.withDefaultTimeout(this.config.cohere ?? {}));
      case "cerebras":
        return new CerebrasProvider(this.withDefaultTimeout(this.config.cerebras ?? {}));
      case "together":
        return new TogetherProvider(this.withDefaultTimeout(this.config.together ?? {}));
      case "perplexity":
        return new PerplexityProvider(this.withDefaultTimeout(this.config.perplexity ?? {}));
      case "xai":
        return new XaiProvider(this.withDefaultTimeout(this.config.xai ?? {}));
      case "groq":
        return new GroqProvider(this.withDefaultTimeout(this.config.groq ?? {}));
      case "zai":
        return new ZaiProvider(this.withDefaultTimeout(this.config.zai ?? {}));
      case "machine1":
        return new Machine1Provider(this.withDefaultTimeout(this.config.machine1 ?? {}));
      case "cluster":
        return new ClusterProvider(this.withDefaultTimeout(this.config.cluster ?? {}));
      case "dirgha":
        return new DirghaProvider(this.withDefaultTimeout(this.config.dirgha ?? {}));
      case "custom": {
        const cfg = this.withDefaultTimeout(this.config.custom ?? {});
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
