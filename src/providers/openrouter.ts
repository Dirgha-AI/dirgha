/**
 * OpenRouter provider. OpenAI-compatible, with three conveniences:
 *   - Includes the free tier Ling model used for code generation.
 *   - Emits provider-identifying headers that the OpenRouter console
 *     surfaces (HTTP-Referer, X-Title).
 *   - Supports free-tier models via the ":free" suffix.
 */

import type { AgentEvent } from "../kernel/types.js";
import type { Provider, StreamRequest, ProviderConfig } from "./iface.js";
import { ProviderError } from "./iface.js";
import { streamChatCompletions } from "./openai-compat.js";

const DEFAULT_BASE = "https://openrouter.ai/api/v1";

/**
 * Tool-call incompatibilities on OpenRouter. This is a DENYLIST, not an
 * allowlist: OpenRouter adds models weekly, and every unknown model that is
 * dropped from an allowlist silently receives `tools: undefined`, which makes
 * the model emit Markdown code fences instead of real tool calls. That was
 * the root cause of `dirgha verify` never editing files with
 * `nvidia/nemotron-3.5-lightning:free`.
 *
 * Only models that provably cannot speak the standard OpenAI
 * `delta.tool_calls` protocol belong here.
 */
const TOOL_INCOMPATIBLE = [
  // OR's minimax emits XML tool calls (<minimax:tool_call>) instead of the
  // standard JSON delta.tool_calls protocol, which leaks raw XML into the TUI.
  /^minimaxai\//,
  /^minimax\//,
];

// free-tier models emit chain-of-thought as plain delta.content
// prose with no XML tags — it must be handled as a thinking model so the
// content is routed to thinking_delta rather than surfacing as visible text.
const THINKING_PATTERNS = [
  /^deepseek-ai\//,
  /^anthropic\/claude-opus/,
  /^openai\/o[1-9]/,
  /^tencent\/hy3/,
];

export class OpenRouterProvider implements Provider {
  readonly id = "openrouter";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly appName: string;
  private readonly appUrl: string;

  constructor(config: ProviderConfig & { appName?: string; appUrl?: string }) {
    this.apiKey = config.apiKey ?? process.env.OPENROUTER_API_KEY ?? "";
    if (!this.apiKey)
      throw new ProviderError("OPENROUTER_API_KEY is required. Set it via one of: (1) export OPENROUTER_API_KEY=sk-or-... in your shell, (2) run `dirgha login --provider=openrouter --key=sk-or-...`, or (3) inside the CLI type /keys to open the keystore.", this.id);
    // Local mock servers / self-hosted OpenAI-compatible gateways can point
    // the OpenRouter adapter at a different base without a config file.
    const envBase =
      process.env.OPENROUTER_BASE_URL ?? process.env.DIRGHA_OPENROUTER_BASE_URL;
    this.baseUrl = (config.baseUrl ?? envBase ?? DEFAULT_BASE).replace(/\/+$/, "");
    // OR's free-tier models (hy3, ling, etc.) can take 30–60 s for the
    // first byte on long prompts; multi-turn coding sprints need more
    // headroom. 300 s leaves the timer well above legitimate latency
    // without making a genuine hang invisible. Override with
    // `--provider-timeout-ms`, DIRGHA_PROVIDER_TIMEOUT_MS, or
    // `config.providerTimeoutMs`.
    this.timeoutMs = config.timeoutMs ?? 300_000;
    this.appName = config.appName ?? "dirgha-cli";
    this.appUrl = config.appUrl ?? "https://dirgha.ai";
  }

  supportsTools(modelId: string): boolean {
    const base = modelId.replace(/:free$/, "").replace(/^openrouter\//, "");
    return !TOOL_INCOMPATIBLE.some((rx) => rx.test(base));
  }

  supportsThinking(modelId: string): boolean {
    const base = modelId.replace(/:free$/, "").replace(/^openrouter\//, "");
    return THINKING_PATTERNS.some((rx) => rx.test(base));
  }

  stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    const model = req.model.replace(/^openrouter\//, "");
    return streamChatCompletions({
      providerName: this.id,
      endpoint: `${this.baseUrl}/chat/completions`,
      apiKey: this.apiKey,
      model,
      messages: req.messages,
      tools: this.supportsTools(req.model) ? req.tools : undefined,
      temperature: req.temperature,
      maxTokens: req.maxTokens,
      signal: req.signal,
      timeoutMs: this.timeoutMs,
      stallTimeoutMs: this.timeoutMs,
      includeThinking: this.supportsThinking(req.model),
      extraHeaders: {
        "HTTP-Referer": this.appUrl,
        "X-Title": this.appName,
      },
    });
  }
}
