/**
 * Context / token accounting for a running session.
 *
 * The estimator is deliberately injectable: production uses the same
 * ~4-chars-per-token heuristic as the rest of the kernel, while tests (and
 * future exact tokenizers) can supply their own `Tokenizer` and get fully
 * deterministic numbers. One `measure()` pass breaks a message list down by
 * source so callers can show where the context budget is going:
 *
 *   - messages     text + thinking parts
 *   - toolInputs   tool_use arguments (JSON)
 *   - toolOutputs  tool_result payloads
 *   - filePaths    unique files referenced by tool inputs
 *
 * Nothing here talks to a provider; it is pure accounting.
 */

import type { Message, Role } from "../kernel/types.js";

/** Maps text to a token count. Must be deterministic. */
export type Tokenizer = (text: string) => number;

export interface TokenEstimatorOptions {
  /** Defaults to the kernel heuristic (~4 chars per token). */
  tokenizer?: Tokenizer;
  /** Fixed per-message framing cost (role markers, separators). Default 0. */
  messageOverhead?: number;
}

export interface ContextMeasurement {
  /** Total estimated tokens: every part plus per-message overhead. */
  total: number;
  /** Tokens from text/thinking parts. */
  messages: number;
  /** Tokens from tool_use arguments. */
  toolInputs: number;
  /** Tokens from tool_result payloads. */
  toolOutputs: number;
  /** Tokens attributed to system-role messages. */
  system: number;
  messageCount: number;
  toolOutputCount: number;
  /** Unique file paths referenced by tool calls, in first-seen order. */
  filePaths: string[];
  byRole: Record<Role, number>;
}

export interface TokenEstimator {
  readonly tokenizer: Tokenizer;
  readonly messageOverhead: number;
  /** Count one text fragment. */
  count(text: string): number;
  /** Count one message (all parts plus framing overhead). */
  countMessage(message: Message): number;
  /** Count a message list. */
  countMessages(messages: Message[]): number;
  /** Full breakdown for a message list. */
  measure(messages: Message[]): ContextMeasurement;
}

/** Kernel heuristic: ~4 characters per token. */
export const defaultTokenizer: Tokenizer = (text: string): number =>
  text.length === 0 ? 0 : Math.ceil(text.length / 4);

/** Keys in tool inputs that name a file. */
const FILE_KEYS = new Set([
  "file_path",
  "filePath",
  "notebook_path",
  "path",
  "file",
]);

function looksLikePath(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  if (/^[a-z]+:\/\//i.test(value)) return false; // URL, not a file
  if (/[\n\r]/.test(value)) return false;
  return true;
}

function collectFileRefs(value: unknown, out: Set<string>): void {
  if (typeof value === "string" || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectFileRefs(item, out);
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (typeof child === "string" && FILE_KEYS.has(key) && looksLikePath(child)) {
      out.add(child);
    } else if (key === "files" && Array.isArray(child)) {
      for (const file of child) {
        if (typeof file === "string" && looksLikePath(file)) out.add(file);
      }
    } else {
      collectFileRefs(child, out);
    }
  }
}

/** Unique file paths referenced by tool calls in the message list. */
export function extractFileReferences(messages: Message[]): string[] {
  const refs = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "tool_use") continue;
      collectFileRefs(part.input, refs);
    }
  }
  return [...refs];
}

function partsOf(message: Message): Array<
  { kind: "text"; text: string } |
  { kind: "toolInput"; text: string } |
  { kind: "toolOutput"; text: string }
> {
  if (typeof message.content === "string") {
    return message.content.length > 0
      ? [{ kind: "text", text: message.content }]
      : [];
  }
  return message.content.map((part) => {
    switch (part.type) {
      case "text":
      case "thinking":
        return { kind: "text" as const, text: part.text };
      case "tool_use":
        return {
          kind: "toolInput" as const,
          text: JSON.stringify(part.input ?? {}),
        };
      case "tool_result":
        return { kind: "toolOutput" as const, text: part.content };
    }
  });
}

export function createTokenEstimator(
  options: TokenEstimatorOptions = {},
): TokenEstimator {
  const tokenizer = options.tokenizer ?? defaultTokenizer;
  const messageOverhead = options.messageOverhead ?? 0;
  const count = (text: string): number =>
    text.length === 0 ? 0 : Math.ceil(tokenizer(text));

  const countMessage = (message: Message): number => {
    let total = messageOverhead;
    for (const part of partsOf(message)) total += count(part.text);
    return total;
  };

  const countMessages = (messages: Message[]): number =>
    messages.reduce((sum, message) => sum + countMessage(message), 0);

  const measure = (messages: Message[]): ContextMeasurement => {
    const byRole: Record<Role, number> = {
      system: 0,
      user: 0,
      assistant: 0,
      tool: 0,
    };
    let total = 0;
    let textTokens = 0;
    let toolInputs = 0;
    let toolOutputs = 0;
    let system = 0;
    let toolOutputCount = 0;

    for (const message of messages) {
      let messageTokens = messageOverhead;
      for (const part of partsOf(message)) {
        const tokens = count(part.text);
        messageTokens += tokens;
        if (part.kind === "text") textTokens += tokens;
        else if (part.kind === "toolInput") toolInputs += tokens;
        else {
          toolOutputs += tokens;
          toolOutputCount += 1;
        }
      }
      byRole[message.role] += messageTokens;
      if (message.role === "system") system += messageTokens;
      total += messageTokens;
    }

    return {
      total,
      messages: textTokens,
      toolInputs,
      toolOutputs,
      system,
      messageCount: messages.length,
      toolOutputCount,
      filePaths: extractFileReferences(messages),
      byRole,
    };
  };

  return { tokenizer, messageOverhead, count, countMessage, countMessages, measure };
}

/** Human-friendly token count: 999, 12.3k, 1.25M. */
export function formatTokenCount(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

/** One-shot convenience wrapper around `createTokenEstimator().measure`. */
export function measureContext(
  messages: Message[],
  options?: TokenEstimatorOptions,
): ContextMeasurement {
  return createTokenEstimator(options).measure(messages);
}

/**
 * One-line context status for the REPL status line / status bar, e.g.
 * `ctx ~12.3k/128.0k (10%) · 42 msgs · 3 tool out · 2 files`.
 */
export function renderContextStatus(
  measurement: ContextMeasurement,
  contextWindow?: number,
): string {
  const window =
    contextWindow && contextWindow > 0
      ? `/${formatTokenCount(contextWindow)} (${Math.min(
          100,
          Math.round((measurement.total / contextWindow) * 100),
        )}%)`
      : "";
  const parts = [
    `ctx ~${formatTokenCount(measurement.total)}${window}`,
    `${measurement.messageCount} msg${measurement.messageCount === 1 ? "" : "s"}`,
  ];
  if (measurement.toolOutputCount > 0) {
    parts.push(`${measurement.toolOutputCount} tool out`);
  }
  if (measurement.filePaths.length > 0) {
    parts.push(
      `${measurement.filePaths.length} file${measurement.filePaths.length === 1 ? "" : "s"}`,
    );
  }
  return parts.join(" · ");
}
