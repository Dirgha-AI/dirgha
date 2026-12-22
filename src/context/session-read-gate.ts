/**
 * Read-time content gate for persisted session messages.
 *
 * A session transcript is persisted memory: it survives on disk and is
 * replayed into a later prompt by `/resume`, the daemon, the Ink TUI and the
 * headless run. The write path cannot protect a log that predates the gate,
 * was hand-edited, or was written by another process, so every default read
 * redacts the content it is about to return and scans it with the same
 * detector used for memory notes ({@link scanPersistedMemoryForRead}).
 *
 * The gate is all-or-nothing per message: a message that trips the scanner is
 * withheld whole (partial instructions are not trustworthy) and reported by
 * rule id only. Kept messages come back redacted, never as the on-disk
 * originals. Raw bytes stay available through the explicit `...Trusted`
 * session helpers for internal callers that need them (reconcile, fork,
 * rewind, metadata-only readers and archival export).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ContentPart, Message } from "../kernel/types.js";
import { filterPersistedMemoryForRead } from "./memory-content-guard.js";
import { redactMemoryText } from "./memory-policy.js";

/**
 * The final, redacted text of a message that could reach a prompt: every
 * text-bearing field, one logical line each so a line-anchored scanner rule
 * still sees the original line start.
 */
export function messageReadText(message: Message): string {
  const lines: string[] = [];
  if (message.name !== undefined) lines.push(message.name);
  if (typeof message.content === "string") {
    lines.push(...message.content.split("\n"));
  } else {
    for (const part of message.content) lines.push(...partLines(part));
  }
  return redactMemoryText(lines.join("\n"));
}

function partLines(part: ContentPart): string[] {
  switch (part.type) {
    case "text":
    case "thinking":
      return part.text.split("\n");
    case "tool_use":
      return [
        part.name,
        ...JSON.stringify(part.input ?? null).split("\n"),
      ];
    case "tool_result":
      return part.content.split("\n");
  }
}

/** Redact every text-bearing field of a message, preserving its shape. */
export function redactMessageForRead(message: Message): Message {
  return {
    ...message,
    ...(message.name !== undefined
      ? { name: redactMemoryText(message.name) }
      : {}),
    content:
      typeof message.content === "string"
        ? redactMemoryText(message.content)
        : message.content.map(redactPart),
  };
}

function redactPart(part: ContentPart): ContentPart {
  switch (part.type) {
    case "text":
      return { ...part, text: redactMemoryText(part.text) };
    case "thinking":
      // `signature` is an opaque provider token, not prompt text: redacting it
      // would break replay without removing any content.
      return { ...part, text: redactMemoryText(part.text) };
    case "tool_use":
      return {
        ...part,
        name: redactMemoryText(part.name),
        input: redactContentValue(part.input),
      };
    case "tool_result":
      return { ...part, content: redactMemoryText(part.content) };
  }
}

/** Recursively redact string values (and object keys) of JSON-shaped data. */
function redactContentValue(value: unknown): unknown {
  if (typeof value === "string") return redactMemoryText(value);
  if (Array.isArray(value)) return value.map(redactContentValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[redactMemoryText(key)] = redactContentValue(inner);
    }
    return out;
  }
  return value;
}

/** Messages that survived the read gate, plus what was dropped and why. */
export interface MessageReadFilter {
  readonly kept: Message[];
  readonly dropped: number;
  /** Rule ids behind the drops (deduplicated, declaration order). */
  readonly rules: readonly string[];
}

/**
 * Filter messages through the read gate. Poisoned messages are dropped and
 * reported by the caller; kept messages are returned redacted.
 */
export function filterMessagesForRead(
  messages: readonly Message[],
): MessageReadFilter {
  const filtered = filterPersistedMemoryForRead(messages, messageReadText);
  return {
    kept: filtered.kept.map(({ item }) => redactMessageForRead(item)),
    dropped: filtered.dropped,
    rules: filtered.rules,
  };
}
