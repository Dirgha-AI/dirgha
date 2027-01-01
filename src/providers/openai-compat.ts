/**
 * Shared OpenAI-compatible /chat/completions streaming adapter.
 *
 * Most providers (NIM, OpenRouter, OpenAI, local model runners) speak the
 * same SSE wire format: a stream of `data: {...}` lines carrying chat
 * completion deltas, terminated by `data: [DONE]`. This file parses that
 * stream into canonical AgentEvents. All provider adapters that speak the
 * OpenAI-compatible dialect use this helper; they differ only in base
 * URL, model roster, and per-model request shaping.
 */

import type {
  AgentEvent,
  Message,
  ContentPart,
  ToolDefinition,
} from "../kernel/types.js";
import { streamSSE } from "./http.js";
import { ProviderError } from "./iface.js";
import { repairJSON } from "../utils/json-repair.js";
import { mapOpenAIFinishReason } from "./stop-reason.js";

export interface OpenAICompatCallOptions {
  providerName: string;
  endpoint: string;
  apiKey: string;
  model: string;
  messages: Message[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  toolChoice?: "auto" | "required" | "none";
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  sanitizeToolDescriptions?: (desc: string) => string;
  includeThinking?: boolean;
}

export async function* streamChatCompletions(
  opts: OpenAICompatCallOptions,
): AsyncIterable<AgentEvent> {
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: toOpenAIMessages(opts.messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.tools && opts.tools.length > 0) {
    body.tools = toOpenAITools(opts.tools, opts.sanitizeToolDescriptions);
    if (opts.toolChoice) {
      if (opts.toolChoice === "auto") {
        // skip setting tool_choice (default behavior)
      } else if (opts.toolChoice === "required") {
        body.tool_choice = "required";
      } else {
        body.tool_choice = opts.toolChoice; // 'none'
      }
    }
  }
  if (opts.extraBody) Object.assign(body, opts.extraBody);

  const state = new StreamState(opts.includeThinking ?? false);

  try {
    for await (const payload of streamSSE({
      providerName: opts.providerName,
      url: opts.endpoint,
      apiKey: opts.apiKey,
      body,
      extraHeaders: opts.extraHeaders,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      stallTimeoutMs: opts.stallTimeoutMs,
    })) {
      if (payload === "[DONE]") break;
      let chunk: ChatCompletionChunk;
      try {
        chunk = JSON.parse(payload) as ChatCompletionChunk;
      } catch {
        const repaired = repairJSON(payload) as ChatCompletionChunk;
        if (!repaired || !repaired.choices) continue;
        chunk = repaired;
      }
      yield* state.ingest(chunk);
    }
  } finally {
    yield* state.finalise();
  }
}

function toOpenAIMessages(messages: Message[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "tool") continue;
    if (typeof msg.content === "string") {
      out.push({
        role: msg.role === "assistant" ? "assistant" : msg.role,
        content: msg.content,
      });
      continue;
    }
    const parts = msg.content;
    if (msg.role === "assistant") {
      const texts: string[] = [];
      const thinkings: string[] = [];
      const toolCalls: OpenAIAssistantToolCall[] = [];
      for (const p of parts) {
        if (p.type === "text") texts.push(p.text);
        else if (p.type === "thinking") thinkings.push(p.text);
        else if (p.type === "tool_use") {
          toolCalls.push({
            id: p.id,
            type: "function",
            function: {
              name: p.name,
              arguments: JSON.stringify(p.input ?? {}),
            },
          });
        }
      }
      const assistantMsg: OpenAIMessage = {
        role: "assistant",
        content: texts.length > 0 ? texts.join("") : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        // Always echo reasoning_content when present — required for multi-turn
        // reasoning models (DeepSeek, NIM). Both fields may coexist.
        ...(thinkings.length > 0 ? { reasoning_content: thinkings.join("") } : {}),
      };
      out.push(assistantMsg);
      continue;
    }
    const results: ContentPart[] = parts.filter(
      (p) => p.type === "tool_result",
    );
    const texts: string[] = parts
      .filter(
        (p): p is Extract<ContentPart, { type: "text" }> => p.type === "text",
      )
      .map((p) => p.text);
    // Tool messages must immediately follow the assistant message that issued
    // the tool calls. Push role:"tool" messages BEFORE any user text so
    // OpenAI doesn't return HTTP 400 ("tool messages must follow assistant").
    for (const r of results) {
      if (r.type !== "tool_result") continue;
      out.push({
        role: "tool",
        tool_call_id: r.toolUseId,
        content: r.content,
      });
    }
    if (texts.length > 0)
      out.push({
        role: msg.role === "system" ? "system" : "user",
        content: texts.join(""),
      });
  }
  return out;
}

function toOpenAITools(
  tools: ToolDefinition[],
  sanitize?: (desc: string) => string,
): OpenAITool[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: sanitize ? sanitize(t.description) : t.description,
      parameters: t.inputSchema ?? { type: "object", properties: {} },
    },
  }));
}

class StreamState {
  private textOpen = false;
  private thinkingOpen = false;
  /**
   * Streamed tool calls are keyed by the protocol-level `index`, NOT by id.
   * Several providers (notably reasoning models) send the `id` in a later
   * SSE chunk than the function name/arguments. Keying by id used to create a
   * second entry when the id finally arrived, duplicating the tool call and
   * leaving the first one orphaned. The id we emit at `toolcall_start` is
   * stable for the whole stream and echoed back to the provider on the next
   * turn, so it must never be changed mid-stream.
   */
  private toolOpen = new Map<number, { id: string; name: string; nameAtStart: string; bufferedJson: string }>();
  // Some OpenAI-compatible servers (StepFun's plan endpoint, for one) attach a
  // `usage` object to every chunk: the first one carries completion_tokens=0
  // and the counters grow as the stream proceeds. Locking onto the first usage
  // recorded zero output tokens for every turn. Merge monotonically instead
  // and emit one usage event at the end of the stream.
  private usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null = null;
  private stopReasonEmitted = false;
  // Buffer for inline <think>...</think> blocks that split across
  // chunks. Once we see the open tag, accumulate until the close tag
  // arrives. Anything before/after is text.
  private inThinkBlock = false;
  private static readonly THINK_OPEN_RE =
    /<(?:think|thinking|reasoning|thought|REASONING_SCRATCHPAD)>/i;
  private static readonly THINK_CLOSE_RE =
    /<\/(?:think|thinking|reasoning|thought|REASONING_SCRATCHPAD)>/i;
  // includeThinking is accepted but not used to gate event emission —
  // reasoning content is always yielded so assembleTurn can echo it back
  // on multi-turn DeepSeek API calls (omitting it causes HTTP 400
  // ("reasoning_content must be passed back to the API"). The display
  // preference is handled by the TUI layer (showThinking flag).
  constructor(_includeThinking: boolean) {}

  /** Split a content delta into text + thinking pieces, honoring open <think> blocks across chunks. */
  private routeContent(input: string): { text: string; thinking: string } {
    let text = "";
    let thinking = "";
    let s = input;
    while (s.length > 0) {
      if (this.inThinkBlock) {
        const close = s.match(StreamState.THINK_CLOSE_RE);
        if (!close || close.index === undefined) {
          thinking += s;
          s = "";
          break;
        }
        thinking += s.slice(0, close.index);
        this.inThinkBlock = false;
        s = s.slice(close.index + close[0].length);
      } else {
        const open = s.match(StreamState.THINK_OPEN_RE);
        if (!open || open.index === undefined) {
          text += s;
          s = "";
          break;
        }
        text += s.slice(0, open.index);
        this.inThinkBlock = true;
        s = s.slice(open.index + open[0].length);
      }
    }
    return { text, thinking };
  }

  *ingest(chunk: ChatCompletionChunk): Generator<AgentEvent> {
    this.recordUsage(chunk);
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? {};

    // Reasoning channel: DeepSeek's native API uses `reasoning_content`,
    // NVIDIA NIM's hosted DeepSeek-V4 uses `reasoning`. Accept both.
    // Without this fallback, NIM's flash variant emits all its output on
    // the `reasoning` channel and dirgha sees zero text → empty reply.
    //
    // Always capture reasoning content regardless of the includeThinking
    // display flag. The API requires reasoning_content to be echoed back
    // verbatim on every subsequent turn — omitting it causes HTTP 400
    // ("reasoning_content must be passed back to the API"). The display
    // preference only gates whether these deltas are rendered in the TUI.
    {
      const d = delta as { reasoning_content?: string; reasoning?: string };
      const r =
        (typeof d.reasoning_content === "string" && d.reasoning_content) ||
        (typeof d.reasoning === "string" && d.reasoning) ||
        "";
      if (r.length > 0) {
        // Close any open text stream before starting thinking — otherwise
        // consumers see thinking_start while textOpen is still true, producing
        // an overlapping/invalid event sequence.
        if (this.textOpen) {
          yield { type: "text_end" };
          this.textOpen = false;
        }
        if (!this.thinkingOpen) {
          yield { type: "thinking_start" };
          this.thinkingOpen = true;
        }
        yield { type: "thinking_delta", delta: r };
      }
    }

    if (typeof delta.content === "string" && delta.content.length > 0) {
      const routed = this.routeContent(delta.content);
      if (routed.text.length > 0) {
        if (this.thinkingOpen) {
          yield { type: "thinking_end" };
          this.thinkingOpen = false;
        }
        if (!this.textOpen) {
          yield { type: "text_start" };
          this.textOpen = true;
        }
        yield { type: "text_delta", delta: routed.text };
      }
      if (routed.thinking.length > 0) {
        if (this.textOpen) {
          yield { type: "text_end" };
          this.textOpen = false;
        }
        if (!this.thinkingOpen) {
          yield { type: "thinking_start" };
          this.thinkingOpen = true;
        }
        yield { type: "thinking_delta", delta: routed.thinking };
      }
    }

    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        const index = tc.index ?? 0;
        let entry = this.toolOpen.get(index);
        if (!entry) {
          const name = tc.function?.name ?? "";
          const id =
            tc.id && tc.id.length > 0
              ? tc.id
              : `tc-${index}-${Date.now().toString(36)}`;
          entry = { id, name, nameAtStart: name, bufferedJson: "" };
          this.toolOpen.set(index, entry);
          if (this.textOpen) {
            yield { type: "text_end" };
            this.textOpen = false;
          }
          if (this.thinkingOpen) {
            yield { type: "thinking_end" };
            this.thinkingOpen = false;
          }
          yield { type: "toolcall_start", id, name };
        } else if (!entry.name && tc.function?.name) {
          // Late function name: keep the same id/entry, surface the name at
          // toolcall_end so assembleTurn can still route the call correctly.
          entry.name = tc.function.name;
        }
        // A late `tc.id` is intentionally ignored. The id emitted at
        // toolcall_start is the one used in toolcall_delta and echoed back on
        // the next turn; switching it here would orphan the call.
        const argsDelta = tc.function?.arguments ?? "";
        if (argsDelta.length > 0) {
          entry.bufferedJson += argsDelta;
          yield { type: "toolcall_delta", id: entry.id, deltaJson: argsDelta };
        }
      }
    }

    if (choice.finish_reason) {
      yield* this.closeOpen();
      if (!this.stopReasonEmitted) {
        const mapped = mapOpenAIFinishReason(choice.finish_reason);
        if (mapped) {
          this.stopReasonEmitted = true;
          yield { type: "stop_reason", reason: mapped };
        }
      }
    }
  }

  *finalise(): Generator<AgentEvent> {
    yield* this.closeOpen();
    if (this.usage !== null) {
      yield { type: "usage", ...this.usage };
    }
  }

  private *closeOpen(): Generator<AgentEvent> {
    if (this.textOpen) {
      yield { type: "text_end" };
      this.textOpen = false;
    }
    if (this.thinkingOpen) {
      yield { type: "thinking_end" };
      this.thinkingOpen = false;
    }
    for (const entry of this.toolOpen.values()) {
      const input = parseArguments(entry.bufferedJson);
      // Only attach `name` when it arrived after toolcall_start, so the common
      // case stays byte-identical for existing consumers/tests.
      yield {
        type: "toolcall_end",
        id: entry.id,
        input,
        ...(entry.name !== entry.nameAtStart ? { name: entry.name } : {}),
      };
    }
    this.toolOpen.clear();
  }

  private recordUsage(chunk: ChatCompletionChunk): void {
    const usage = chunk.usage;
    if (!usage) return;
    const inputTokens = usage.prompt_tokens ?? 0;
    const outputTokens = usage.completion_tokens ?? 0;
    const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
    this.usage = {
      inputTokens: Math.max(this.usage?.inputTokens ?? 0, inputTokens),
      outputTokens: Math.max(this.usage?.outputTokens ?? 0, outputTokens),
      cachedTokens: Math.max(this.usage?.cachedTokens ?? 0, cachedTokens),
    };
  }
}

function parseArguments(json: string): unknown {
  if (!json) return {};
  try {
    return JSON.parse(json);
  } catch {
    return repairJSON(json);
  }
}

interface ChatCompletionChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: OpenAIDeltaToolCall[];
      [key: string]: unknown;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

interface OpenAIDeltaToolCall {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIAssistantToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIAssistantToolCall[];
  reasoning_content?: string;
}

interface OpenAITool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: unknown;
  };
}

void ProviderError;
