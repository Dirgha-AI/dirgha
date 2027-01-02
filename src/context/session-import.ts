/**
 * Normalise transcript messages arriving from other surfaces.
 *
 * A Dirgha Desktop handoff bundle stores each message as `{ role, text, ... }`
 * while session files and provider adapters assume `content` is a string or an
 * array of content parts. Anything imported is brought to that shape before it
 * reaches the read gate or the agent loop.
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

function str(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) if (typeof record[key] === "string") return record[key] as string;
  return undefined;
}

function nestedText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(nestedText).filter(Boolean).join("\n");
  const record = asRecord(value);
  if (!record) return value === undefined || value === null ? "" : String(value);
  return str(record, "text", "content") ?? "";
}

function normalisePart(raw: unknown): ContentPart | null {
  if (typeof raw === "string") return raw.length > 0 ? { type: "text", text: raw } : null;
  const record = asRecord(raw);
  if (!record) return raw === undefined || raw === null ? null : { type: "text", text: String(raw) };
  switch (str(record, "type") ?? "") {
    case "text":
      return { type: "text", text: str(record, "text", "content") ?? "" };
    case "thinking":
      return { type: "thinking", text: str(record, "text", "content") ?? "" };
    case "tool_use":
      return {
        type: "tool_use",
        id: str(record, "id") ?? "imported-tool-use",
        name: str(record, "name") ?? "unknown",
        input: asRecord(record.input) ? (record.input as Record<string, unknown>) : {},
      };
    case "tool_result":
      return {
        type: "tool_result",
        toolUseId: str(record, "toolUseId", "tool_use_id", "id") ?? "imported-tool-result",
        content: nestedText(record.content),
        isError: record.isError === true || record.is_error === true,
      };
    default: {
      // Unknown or untyped blocks: keep their text so nothing silently vanishes.
      return { type: "text", text: str(record, "text", "content") ?? JSON.stringify(record) };
    }
  }
}

/** Coerce any imported `content` shape to a string or a validated block list. */
export function normaliseMessageContent(content: unknown): string | ContentPart[] {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(normalisePart).filter((part): part is ContentPart => part !== null);
  }
  if (content === undefined || content === null) return "";
  const record = asRecord(content);
  if (record) return typeof record.text === "string" ? record.text : JSON.stringify(record);
  return String(content);
}

/**
 * Turn one raw imported record into a message, or `null` when it has no role.
 * Desktop handoff items carry `text`; `content` may be a string, a part array
 * or a single block object.
 */
export function normaliseImportedMessage(raw: unknown): Message | null {
  const record = asRecord(raw);
  const rawRole = record ? str(record, "role", "author", "sender") : undefined;
  if (!record || !rawRole) return null;
  const role: Role = ROLES.has(rawRole) ? (rawRole as Role) : "user";
  const content =
    record.content !== undefined && record.content !== null
      ? normaliseMessageContent(record.content)
      : normaliseMessageContent(record.text);
  const name = str(record, "name");
  return name !== undefined ? { role, content, name } : { role, content };
}

/**
 * Repair a message already on disk: legacy imports stored `{ role, text }`
 * without `content`. A message with a valid `content` is returned untouched so
 * the read gate validates it and keeps every field (thinking signatures too).
 */
export function normaliseStoredMessage(message: unknown): Message {
  const record = asRecord(message);
  if (!record) return { role: "user", content: "" };
  if (typeof record.content === "string" || Array.isArray(record.content)) {
    return record as unknown as Message;
  }
  const role = (typeof record.role === "string" ? record.role : "user") as Role;
  const text = typeof record.text === "string" ? record.text : "";
  const name = typeof record.name === "string" ? record.name : undefined;
  return name !== undefined ? { role, content: text, name } : { role, content: text };
}
