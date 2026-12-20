/**
 * Streaming token-usage capture.
 *
 * OpenAI streams report usage in a final chunk when the request sets
 * `stream_options: { include_usage: true }`; Anthropic streams report input
 * tokens in `message_start` and output tokens in `message_delta`. This module
 * observes parsed SSE events and keeps the latest reported counts. If the
 * provider never reports usage, counts stay `"unknown"` — never guessed or
 * recorded as zero.
 */

export type StreamTokenCount = number | "unknown";

export interface StreamUsageSnapshot {
  promptTokens: StreamTokenCount;
  completionTokens: StreamTokenCount;
  model?: string;
}

export interface StreamUsageCollector {
  /** Observes one parsed SSE event (JSON data payload). */
  observe(parsedEvent: unknown): void;
  snapshot(): StreamUsageSnapshot;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Creates a usage collector for one streamed response. */
export function createStreamUsageCollector(wire: "openai" | "anthropic"): StreamUsageCollector {
  let promptTokens: StreamTokenCount = "unknown";
  let completionTokens: StreamTokenCount = "unknown";
  let model: string | undefined;

  return {
    observe(parsedEvent: unknown): void {
      if (!isPlainObject(parsedEvent)) return;
      if (wire === "openai") {
        if (typeof parsedEvent.model === "string" && parsedEvent.model) model = parsedEvent.model;
        const usage = parsedEvent.usage;
        if (isPlainObject(usage)) {
          if (isCount(usage.prompt_tokens)) promptTokens = usage.prompt_tokens;
          if (isCount(usage.completion_tokens)) completionTokens = usage.completion_tokens;
        }
        return;
      }
      // Anthropic: message_start carries message.usage.input_tokens and the
      // model; message_delta carries usage.output_tokens.
      if (parsedEvent.type === "message_start" && isPlainObject(parsedEvent.message)) {
        const message = parsedEvent.message;
        if (typeof message.model === "string" && message.model) model = message.model;
        if (isPlainObject(message.usage) && isCount(message.usage.input_tokens)) {
          promptTokens = message.usage.input_tokens;
        }
      } else if (parsedEvent.type === "message_delta" && isPlainObject(parsedEvent.usage)) {
        if (isCount(parsedEvent.usage.output_tokens)) {
          completionTokens = parsedEvent.usage.output_tokens;
        }
      }
    },
    snapshot(): StreamUsageSnapshot {
      return {
        promptTokens,
        completionTokens,
        ...(model ? { model } : {}),
      };
    },
  };
}

/**
 * Returns a copy of an OpenAI streaming payload with
 * `stream_options.include_usage = true` when `enabled` is true and the client
 * has not already set `include_usage`. Non-streaming payloads and payloads that
 * already request usage are returned unchanged.
 */
export function withOpenAIStreamUsageRequest(
  payload: Record<string, unknown>,
  enabled: boolean,
): Record<string, unknown> {
  if (!enabled || payload.stream !== true) return payload;
  const existing = isPlainObject(payload.stream_options) ? payload.stream_options : {};
  if (existing.include_usage === true) return payload;
  return {
    ...payload,
    stream_options: { ...existing, include_usage: true },
  };
}
