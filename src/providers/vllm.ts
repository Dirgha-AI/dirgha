/**
 * vLLM provider — local high-throughput serving runtime via vLLM's
 * OpenAI-compatible /v1/chat/completions endpoint. Default port 8000.
 * Override with VLLM_BASE_URL, VLLM_URL or config.baseUrl. Both a root URL
 * (http://127.0.0.1:8000) and an API URL (http://127.0.0.1:8000/v1) are
 * accepted; the /v1 path is normalised on.
 */

import type { AgentEvent } from '../kernel/types.js';
import type { Provider, StreamRequest, ProviderConfig } from './iface.js';
import { streamChatCompletions } from './openai-compat.js';

export const VLLM_DEFAULT_BASE = 'http://127.0.0.1:8000';

export function normalizeVllmBaseUrl(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (trimmed.length === 0) return `${VLLM_DEFAULT_BASE}/v1`;
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
}

export class VllmProvider implements Provider {
  readonly id = 'vllm';
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly apiKey: string;

  constructor(config: ProviderConfig) {
    const envBase = process.env.VLLM_BASE_URL ?? process.env.VLLM_URL;
    this.baseUrl = normalizeVllmBaseUrl(config.baseUrl ?? envBase ?? VLLM_DEFAULT_BASE);
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.apiKey = config.apiKey ?? process.env.VLLM_API_KEY ?? 'local';
  }

  supportsTools(_modelId: string): boolean {
    return true;
  }

  supportsThinking(_modelId: string): boolean {
    return false;
  }

  stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    const model = req.model.replace(/^vllm\//, '');
    return streamChatCompletions({
      providerName: this.id,
      endpoint: `${this.baseUrl}/chat/completions`,
      apiKey: this.apiKey,
      model,
      messages: req.messages,
      tools: req.tools,
      temperature: req.temperature,
      maxTokens: req.maxTokens,
      signal: req.signal,
      timeoutMs: this.timeoutMs,
    });
  }
}
