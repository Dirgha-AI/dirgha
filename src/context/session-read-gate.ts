/**
 * Read-time gate and canonical DTOs for persisted session content.
 *
 * Inspect raw strings, including JSON keys, before constructing allowlisted
 * message shapes. Newlines stay real: JSON.stringify must never be used as
 * the scanner envelope. Poisoned messages are withheld whole and reported by
 * rule id, never by attacker-controlled snippets.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ContentPart, Message } from "../kernel/types.js";
import {
  filterPersistedMemoryForRead,
  scanPersistedMemoryForRead,
} from "./memory-content-guard.js";
import { redactMemoryText } from "./memory-policy.js";

const ROLES = new Set(["system", "user", "assistant", "tool"]);
const RAW_VALUE_DEPTH_LIMIT = 32;
const RAW_VALUE_ITEM_LIMIT = 2_000;

export function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const INVALID_PERSISTED_VALUE = "[invalid persisted value]";

interface RawValueRead {
  readonly text: string;
  readonly complete: boolean;
}

/** Raw text/keys, with structure made explicit rather than concatenated. */
function readRawValue(value: unknown): RawValueRead {
  const lines: string[] = [];
  let items = 0;
  let complete = true;
  function visit(inner: unknown, depth: number): void {
    if (!complete) return;
    if (++items > RAW_VALUE_ITEM_LIMIT || depth > RAW_VALUE_DEPTH_LIMIT) {
      // Never continue scanning a benign prefix: an omitted branch could be
      // the one containing a poisoned key or instruction.
      complete = false;
      lines.length = 0;
      return;
    }
    if (typeof inner === "string") {
      for (const line of inner.split("\n")) lines.push(line.replace(/^>+/, ""));
      return;
    }
    if (inner === null || typeof inner === "boolean") return;
    if (typeof inner === "number") {
      if (!Number.isFinite(inner)) complete = false;
      return;
    }
    if (Array.isArray(inner)) {
      lines.push("[list]");
      for (const item of inner) visit(item, depth + 1);
      lines.push("[/list]");
      return;
    }
    if (plainObject(inner)) {
      lines.push("[object]");
      for (const [key, item] of Object.entries(inner)) {
        for (const line of key.split("\n")) lines.push(`${line.replace(/^>+/, "")} [value]`);
        visit(item, depth + 1);
      }
      lines.push("[/object]");
      return;
    }
    complete = false;
    lines.push(INVALID_PERSISTED_VALUE);
  }
  visit(value, 0);
  return complete
    ? { text: lines.join("\n"), complete: true }
    : { text: INVALID_PERSISTED_VALUE, complete: false };
}

/** Gate all string values/keys of a persisted record, without serializing it. */
export function filterPersistedRecordMetadataForRead(
  value: unknown,
  _field: string,
): { dropped: 0 | 1; rules: string[] } {
  const raw = readRawValue(value);
  const scan = scanPersistedMemoryForRead(redactMemoryText(raw.text));
  const rules = raw.complete ? [...scan.rules] : ["invalid_persisted_value"];
  return scan.allowed && raw.complete
    ? { dropped: 0, rules: [] }
    : { dropped: 1, rules };
}

/** Every existing and future string field is scanned, including unknown keys. */
export function messageReadText(message: Message): string {
  return redactMemoryText(readRawValue(message).text);
}

function stringField(value: unknown): value is string {
  return typeof value === "string";
}

/** Rebuild the exact public ContentPart union; unlisted persisted keys are lost. */
function redactPart(part: unknown): ContentPart | undefined {
  if (!plainObject(part) || !stringField(part.type)) return undefined;
  if (part.type === "text" || part.type === "thinking") {
    if (!stringField(part.text)) return undefined;
    if (part.type === "text") return { type: "text", text: redactMemoryText(part.text) };
    const signature = part.signature;
    if (signature !== undefined && !stringField(signature)) return undefined;
    return {
      type: "thinking",
      text: redactMemoryText(part.text),
      // The opaque provider signature must survive byte-exact. Its raw value is
      // scanned by messageReadText; redacting it would break later API replay.
      ...(signature !== undefined ? { signature } : {}),
    };
  }
  if (part.type === "tool_use") {
    if (!stringField(part.id) || !stringField(part.name) || !("input" in part)) return undefined;
    return {
      type: "tool_use",
      id: redactMemoryText(part.id),
      name: redactMemoryText(part.name),
      input: redactContentValue(part.input),
    };
  }
  if (part.type === "tool_result") {
    if (!stringField(part.toolUseId) || !stringField(part.content)) return undefined;
    return {
      type: "tool_result",
      toolUseId: redactMemoryText(part.toolUseId),
      content: redactMemoryText(part.content),
      ...(part.isError !== undefined ? { isError: part.isError === true } : {}),
    };
  }
  return undefined;
}

/** Structural validation is separate from content scanning and cannot weaken it. */
function validMessageShape(message: Message): boolean {
  if (!plainObject(message) || !stringField(message.role) || !ROLES.has(message.role)) return false;
  if (message.name !== undefined && !stringField(message.name)) return false;
  if (stringField(message.content)) return true;
  return Array.isArray(message.content) && message.content.every((part) => validatePart(part));
}

function validatePart(part: unknown): boolean {
  return redactPart(part) !== undefined;
}

/** Rebuild an allowlisted Message; callers use this only after shape validation. */
export function redactMessageForRead(message: Message): Message {
  const content = stringField(message.content)
    ? redactMemoryText(message.content)
    : message.content.map((part) => redactPart(part)!);
  return {
    role: message.role,
    content,
    ...(message.name !== undefined ? { name: redactMemoryText(message.name) } : {}),
  };
}

export function redactContentValue(value: unknown): unknown {
  if (typeof value === "string") return redactMemoryText(value);
  if (Array.isArray(value)) return value.map(redactContentValue);
  if (plainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[redactMemoryText(key)] = redactContentValue(inner);
    }
    return out;
  }
  return value;
}

export interface MessageReadFilter {
  readonly kept: Message[];
  readonly dropped: number;
  readonly rules: readonly string[];
}

/** Scan before validation, so a malicious role/extra key cannot hide in a dropped DTO. */
export function filterMessagesForRead(messages: readonly Message[]): MessageReadFilter {
  let malformed = 0;
  const rules: string[] = [];
  const bounded = messages.filter((message) => {
    const structural = filterPersistedRecordMetadataForRead(message, "session message");
    if (structural.dropped > 0) {
      malformed++;
      for (const rule of structural.rules) if (!rules.includes(rule)) rules.push(rule);
      return false;
    }
    return true;
  });
  const filtered = filterPersistedMemoryForRead(bounded, messageReadText);
  const kept: Message[] = [];
  for (const { item } of filtered.kept) {
    if (!validMessageShape(item)) {
      malformed++;
      continue;
    }
    kept.push(redactMessageForRead(item));
  }
  for (const rule of filtered.rules) if (!rules.includes(rule)) rules.push(rule);
  if (malformed > 0 && !rules.includes("invalid_message")) rules.push("invalid_message");
  return { kept, dropped: filtered.dropped + malformed, rules };
}
