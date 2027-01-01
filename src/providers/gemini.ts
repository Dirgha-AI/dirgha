/**
 * Google Gemini provider.
 *
 * Uses generativelanguage.googleapis.com v1beta with streamGenerateContent.
 * Gemini's wire format is JSON-array-over-SSE rather than delta
 * envelopes, so this adapter has its own ingest loop.
 */

import type { AgentEvent, ContentPart, ToolDefinition } from '../kernel/types.js';
import type { Provider, StreamRequest, ProviderConfig } from './iface.js';
import { ProviderError } from './iface.js';
import { streamSSE } from './http.js';
import { GEMINI_BY_ID } from './gemini-catalogue.js';
import { mapGeminiFinishReason } from './stop-reason.js';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_STALL_TIMEOUT_MS = 30_000;

export class GeminiProvider implements Provider {
  readonly id = 'gemini';
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly stallTimeoutMs: number;

  constructor(config: ProviderConfig) {
    this.apiKey = config.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? '';
    if (!this.apiKey) throw new ProviderError('GEMINI_API_KEY or GOOGLE_API_KEY is required', this.id);
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.stallTimeoutMs = config.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  }

  supportsTools(_modelId: string): boolean {
    return true;
  }

  supportsThinking(modelId: string): boolean {
    const bare = modelId.replace(/^(google|gemini)\//, '').replace(/^gemini-/, '');
    const withPrefix = bare.startsWith('gemini-') ? bare : `gemini-${bare}`;
    return (GEMINI_BY_ID.get(withPrefix)?.thinkingMode ?? 'none') !== 'none';
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    const model = req.model.replace(/^(google|gemini)\//, '').replace(/^gemini-/, '');
    const url = `${this.baseUrl}/models/gemini-${model}:streamGenerateContent?alt=sse`;
    const useThinking = this.supportsThinking(req.model) && req.thinking && req.thinking !== 'off';
    const thinkingParam = useThinking ? (GEMINI_BY_ID.get(`gemini-${model}`)?.thinkingParam ?? null) : null;
    const body = buildGeminiBody(req, thinkingParam);

    let textOpen = false;
    let toolIndex = 0;
    // Gemini reports usageMetadata on the final chunk today, but nothing in the
    // protocol promises it appears only once. openai-compat.ts has the same guard
    // (usageEmitted); without it a mid-stream report would be summed twice.
    let usageEmitted = false;
    let stopReasonEmitted = false;

    // Route through the canonical streamSSE helper rather than a bespoke read
    // loop. That is what gives this adapter the stall detector (no bytes for
    // stallTimeoutMs) and the tail flush for a final line that arrives without a
    // trailing newline - both were missing here, so a wedged Gemini stream hung
    // until the total timeout and a newline-less usage chunk was dropped.
    // The key travels in the `x-goog-api-key` header, so it never appears in
    // the URL (which can end up in network error text); `auth: 'none'` keeps a
    // spurious `Authorization: Bearer` header off the wire.
    for await (const payload of streamSSE({
      providerName: this.id,
      url,
      apiKey: this.apiKey,
      auth: 'none',
      extraHeaders: { 'x-goog-api-key': this.apiKey },
      body,
      signal: req.signal,
      timeoutMs: this.timeoutMs,
      stallTimeoutMs: this.stallTimeoutMs,
    })) {
      let chunk: GeminiStreamChunk;
      try { chunk = JSON.parse(payload) as GeminiStreamChunk; } catch { continue; }
      const candidate = chunk.candidates?.[0];
      // A chunk that carries only usageMetadata has no candidates, and the final
      // chunk of a Gemini stream is exactly that shape. The parts loop below is a
      // no-op for it; usage is emitted after, so nothing is dropped.
      for (const part of candidate?.content?.parts ?? []) {
        if (part.text) {
          if (!textOpen) { yield { type: 'text_start' }; textOpen = true; }
          yield { type: 'text_delta', delta: part.text };
        } else if (part.functionCall) {
          if (textOpen) { yield { type: 'text_end' }; textOpen = false; }
          const id = `fc-${toolIndex++}`;
          const name = part.functionCall.name;
          yield { type: 'toolcall_start', id, name };
          yield { type: 'toolcall_end', id, input: part.functionCall.args ?? {} };
        }
      }
      if (chunk.usageMetadata && !usageEmitted) {
        usageEmitted = true;
        yield {
          type: 'usage',
          inputTokens: chunk.usageMetadata.promptTokenCount ?? 0,
          outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
          cachedTokens: chunk.usageMetadata.cachedContentTokenCount ?? 0,
        };
      }
      if (candidate?.finishReason && !stopReasonEmitted) {
        const mapped = mapGeminiFinishReason(candidate.finishReason);
        if (mapped) {
          stopReasonEmitted = true;
          yield { type: 'stop_reason', reason: mapped };
        }
      }
    }
    if (textOpen) yield { type: 'text_end' };
  }
}

interface GeminiStreamChunk {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; functionCall?: { name: string; args?: unknown } }> };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

function buildGeminiBody(req: StreamRequest, thinkingParam: Record<string, unknown> | null = null): Record<string, unknown> {
  // Build toolUseId → toolName map from all assistant messages so tool_result
  // parts can emit the correct functionResponse.name (Gemini requires the
  // function name, not the call ID, to correlate responses to declarations).
  const toolIdToName = new Map<string, string>();
  for (const msg of req.messages) {
    if (msg.role !== 'assistant') continue;
    const raw = typeof msg.content === 'string' ? [] : msg.content;
    for (const p of raw) {
      if (p.type === 'tool_use') toolIdToName.set(p.id, p.name);
    }
  }

  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  const systemTexts: string[] = [];

  for (const msg of req.messages) {
    if (msg.role === 'system') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : (msg.content as ContentPart[]).filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text').map(p => p.text).join('');
      systemTexts.push(text);
      continue;
    }
    const parts: Array<Record<string, unknown>> = [];
    const raw = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content } as ContentPart] : msg.content;
    for (const p of raw) {
      if (p.type === 'text') {
        parts.push({ text: p.text });
      } else if (p.type === 'tool_use') {
        // Bug 2: assistant tool_use parts must become functionCall entries;
        // previously they were silently dropped, producing parts:[] → HTTP 400.
        parts.push({ functionCall: { name: p.name, args: p.input ?? {} } });
      } else if (p.type === 'tool_result') {
        // Bug 3: tool results must be functionResponse, not plain text.
        // Gemini requires the original function declaration name (e.g. "get_weather"),
        // not the call ID (e.g. "toolu_01ABC"), to correlate the response.
        // Fall back to toolUseId if the map has no entry (graceful degradation).
        const resolvedName = toolIdToName.get(p.toolUseId ?? '') ?? p.toolUseId ?? '';
        parts.push({
          functionResponse: {
            name: resolvedName,
            response: { result: p.content },
          },
        });
      }
    }
    contents.push({ role: msg.role === 'assistant' ? 'model' : 'user', parts });
  }

  const body: Record<string, unknown> = { contents };
  // Concatenate rather than overwrite. This used to assign on every system
  // message, so only the last survived and the earlier prompts were dropped with
  // no error anywhere. anthropic.ts joins them with a blank line; the two
  // adapters should not disagree about the same input.
  if (systemTexts.length > 0) {
    body.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
  }
  if (req.tools && req.tools.length > 0) {
    body.tools = [{
      functionDeclarations: req.tools.map((t: ToolDefinition) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema ?? { type: 'object', properties: {} },
      })),
    }];
  }
  const generationConfig: Record<string, unknown> = {};
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
  // Merge thinking config from catalogue if thinking is requested.
  if (thinkingParam?.generationConfig) {
    Object.assign(generationConfig, (thinkingParam.generationConfig as Record<string, unknown>));
  }
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
  return body;
}
