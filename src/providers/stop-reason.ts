/**
 * Map provider finish reasons onto the canonical StopReason vocabulary so the
 * kernel can distinguish length truncation from a normal stop.
 */

import type { StopReason } from "../kernel/types.js";

export function mapOpenAIFinishReason(reason: string | null | undefined): StopReason | undefined {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "content_filter":
      return "end_turn";
    default:
      return undefined;
  }
}

export function mapAnthropicStopReason(reason: string | null | undefined): StopReason | undefined {
  switch (reason) {
    case "end_turn":
      return "end_turn";
    case "max_tokens":
      return "max_tokens";
    case "tool_use":
      return "tool_use";
    case "stop_sequence":
      return "stop_sequence";
    case "refusal":
      return "end_turn";
    default:
      return undefined;
  }
}

export function mapGeminiFinishReason(reason: string | null | undefined): StopReason | undefined {
  switch (reason) {
    case "STOP":
      return "end_turn";
    case "MAX_TOKENS":
      return "max_tokens";
    default:
      return undefined;
  }
}
