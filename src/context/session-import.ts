/**
 * Normalise transcript messages arriving from other surfaces.
 *
 * A Dirgha Desktop handoff bundle stores each message as `{ role, text, ... }`
 * (the desktop transcript item shape), while `dirgha export-session` writes
 * `{ role, content }` with `content` as a string or a block list. Persisted
 * sessions and provider adapters assume `content` is always a string or an
 * array of content parts, so anything imported must be brought to that shape
 * before it reaches the read gate or the agent loop.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ContentPart, Message, Role } from "../kernel/types.js";

const ROLES: ReadonlySet<string> = new Set(["system", "user", "assistant", "tool"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function textOfNested(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => textOfNested(item))
      .filter((text) => text.length > 0)
      .join("\n");
  }
  const record = asRecord(value);
  if (!record) return value === undefined || value === null ? "" : String(value);
  return stringField(record, "text", "content") ?? "";
}

function normalisePart(raw: unknown): ContentPart | null {
  if (typeof raw === "string") {
    return raw.length > 0 ? { type: "text", text: raw } : null;
  }
  const record = asRecord(raw);
  if (!record) {
    return raw === undefined || raw === null
      ? null
      : { type: "text", text: String(raw) };
  }
  const type = typeof record.type === "string" ? record.type : "";
  switch (type) {
    case "text":
      return { type: "text", text: stringField(record, "text", "content") ?? "" };
    case "thinking":
      return { type: "thinking", text: stringField(record, "text", "content") ?? "" };
    case "tool_use": {
      const id = stringField(record, "id") ?? "imported-tool-use";
      const name = stringField(record, "name") ?? "unknown";
      const input = asRecord(record.input) ? (record.input as Record<string, unknown>) : {};
      return { type: "tool_use", id, name, input };
    }
    case "tool_result": {
      const toolUseId = stringField(record, "toolUseId", "tool_use_id", "id") ?? "imported-tool-result";
      const isError = record.isError === true || record.is_error === true;
      return { type: "tool_result", toolUseId, content: textOfNested(record.content), isError };
    }
    default: {
      // Unknown or untyped blocks: keep their text so nothing silently vanishes.
      const text = stringField(record, "text", "content");
      if (text !== undefined) return { type: "text", text };
      return { type: "text", text: JSON.stringify(record) };
    }
  }
}

/** Coerce any imported `content` shape to a string or a validated block list. */
export function normaliseMessageContent(content: unknown): string | ContentPart[] {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: ContentPart[] = [];
    for (const item of content) {
      const part = normalisePart(item);
      if (part) parts.push(part);
    }
    return parts;
  }
  if (content === undefined || content === null) return "";
  const record = asRecord(content);
  if (record && typeof record.text === "string") return record.text;
  return String(content);
}

/**
 * Turn one raw imported record into a {@link Message}, or `null` when the
 * record is not a recognisable transcript message. Desktop handoff items carry
 * `text` instead of `content`; `content` may be a string, a part array or a
 * single block object.
 */
export function normaliseImportedMessage(raw: unknown): Message | null {
  const record = asRecord(raw);
  if (!record) return null;
  const rawRole = stringField(record, "role", "author", "sender");
  if (!rawRole) return null;
  const role: Role = ROLES.has(rawRole) ? (rawRole as Role) : "user";
  const content =
    record.content !== undefined && record.content !== null
      ? normaliseMessageContent(record.content)
      : normaliseMessageContent(record.text);
  const name = stringField(record, "name");
  return name !== undefined ? { role, content, name } : { role, content };
}

/**
 * Repair a message already on disk. Legacy imports stored `{ role, text }`
 * without `content`; reading those through the gate must not crash.
 */
export function normaliseStoredMessage(message: unknown): Message {
  const record = asRecord(message) ?? {};
  const rawRole = typeof record.role === "string" ? record.role : "user";
  const role: Role = ROLES.has(rawRole) ? (rawRole as Role) : "user";
  const content = normaliseMessageContent(
    record.content !== undefined && record.content !== null
      ? record.content
      : record.text,
  );
  const name = typeof record.name === "string" ? record.name : undefined;
  return name !== undefined ? { role, content, name } : { role, content };
}
