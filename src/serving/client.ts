/**
 * Serving benchmark client — one timed OpenAI-compatible chat completion
 * (streaming SSE) against a vLLM server.
 *
 * Records time-to-first-token (first non-empty content delta), total wall
 * time, token counts from the server's `usage` block (falling back to a
 * content-delta count, labelled `delta_count`, when the server omits usage),
 * and the finish reason. The timing clock is injectable so tests are
 * deterministic.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export interface ServingCompletionRequest {
  model: string;
  prompt: string;
  maxOutputTokens: number;
  temperature: number;
  seed: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ServingCompletionSample {
  ok: boolean;
  /** Monotonic time at request start (ms). */
  started_at_ms: number;
  /** Monotonic time the first content delta arrived, relative to start. */
  ttft_ms: number | null;
  /** Monotonic time from start to stream end. */
  total_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  tokens_source: "usage" | "delta_count";
  finish_reason: string | null;
  error?: string;
}

export interface ServingClientOptions {
  /** API root including the /v1 suffix, e.g. http://127.0.0.1:8000/v1. */
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  /** Monotonic millisecond clock; defaults to performance.now. */
  now?: () => number;
}

interface StreamChunk {
  choices?: Array<{
    delta?: { content?: string | null; reasoning_content?: string | null };
    message?: { content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string } | string;
}

function monotonicNow(): number {
  return performance.now();
}

function parseUsage(chunk: StreamChunk): { prompt?: number; completion?: number } {
  const usage = chunk.usage;
  if (!usage || typeof usage !== "object") return {};
  const out: { prompt?: number; completion?: number } = {};
  if (typeof usage.prompt_tokens === "number") out.prompt = usage.prompt_tokens;
  if (typeof usage.completion_tokens === "number") out.completion = usage.completion_tokens;
  return out;
}

function errorText(chunk: StreamChunk): string | null {
  if (chunk.error === undefined) return null;
  if (typeof chunk.error === "string") return chunk.error;
  return chunk.error.message ?? JSON.stringify(chunk.error);
}

export async function runServingCompletion(
  opts: ServingClientOptions,
  req: ServingCompletionRequest,
): Promise<ServingCompletionSample> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? monotonicNow;
  const startedAt = now();
  const endpoint = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let finishReason: string | null = null;
  let deltaCount = 0;
  let firstDeltaAt: number | null = null;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

  const body = {
    model: req.model,
    messages: [{ role: "user", content: req.prompt }],
    max_tokens: req.maxOutputTokens,
    temperature: req.temperature,
    seed: req.seed,
    stream: true,
    stream_options: { include_usage: true },
  };

  const timeoutMs = req.timeoutMs ?? 300_000;
  const signals: AbortSignal[] = [];
  if (req.signal) signals.push(req.signal);
  if (typeof AbortSignal.timeout === "function") signals.push(AbortSignal.timeout(timeoutMs));
  const signal = signals.length === 1 ? signals[0] : signals.length > 1
    ? AbortSignal.any(signals)
    : undefined;

  const dataLine = (line: string): string | null => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return null;
    if (!trimmed.startsWith("data:")) return null;
    return trimmed.slice("data:".length).trim();
  };

  const ingest = (payload: string): boolean => {
    if (payload === "[DONE]") return true;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(payload) as StreamChunk;
    } catch {
      return false;
    }
    const err = errorText(chunk);
    if (err !== null) throw new Error(`server error: ${err}`);
    const usage = parseUsage(chunk);
    if (usage.prompt !== undefined) promptTokens = usage.prompt;
    if (usage.completion !== undefined) completionTokens = usage.completion;

    const choice = chunk.choices?.[0];
    if (choice) {
      const text = choice.delta?.content ?? choice.message?.content ?? null;
      if (typeof text === "string" && text.length > 0) {
        if (firstDeltaAt === null) firstDeltaAt = now();
        deltaCount += 1;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
    return false;
  };

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 300);
      } catch {
        detail = "";
      }
      throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
    }
    if (!response.body) {
      const text = await response.text();
      for (const line of text.split(/\r?\n/)) {
        const payload = dataLine(line);
        if (payload !== null && ingest(payload)) break;
      }
    } else {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let done = false;
      while (!done) {
        const read = await reader.read();
        if (read.done) break;
        buffer += decoder.decode(read.value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const payload = dataLine(line);
          if (payload !== null && ingest(payload)) {
            done = true;
            break;
          }
          newline = buffer.indexOf("\n");
        }
      }
      if (!done) {
        buffer += decoder.decode();
        for (const line of buffer.split(/\r?\n/)) {
          const payload = dataLine(line);
          if (payload !== null && ingest(payload)) break;
        }
      }
      try {
        await reader.cancel();
      } catch {
        // The stream is already finished; cancellation is best-effort.
      }
    }
  } catch (error) {
    const finishedAt = now();
    return {
      ok: false,
      started_at_ms: startedAt,
      ttft_ms: firstDeltaAt === null ? null : firstDeltaAt - startedAt,
      total_ms: Math.max(0, finishedAt - startedAt),
      prompt_tokens: promptTokens ?? 0,
      completion_tokens: completionTokens ?? deltaCount,
      tokens_source: completionTokens !== undefined ? "usage" : "delta_count",
      finish_reason: finishReason,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const finishedAt = now();
  return {
    ok: true,
    started_at_ms: startedAt,
    ttft_ms: firstDeltaAt === null ? null : firstDeltaAt - startedAt,
    total_ms: Math.max(0, finishedAt - startedAt),
    prompt_tokens: promptTokens ?? 0,
    completion_tokens: completionTokens ?? deltaCount,
    tokens_source: completionTokens !== undefined ? "usage" : "delta_count",
    finish_reason: finishReason,
  };
}
