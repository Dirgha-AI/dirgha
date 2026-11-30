/**
 * The neutral, versioned thread document every importer produces.
 *
 * One shape for Claude Code, Codex and OpenCode sessions, so a thread imported
 * from any of them can be read, compared and re-emitted without knowing which
 * agent wrote it. Anything an importer cannot map goes to `unsupported` with a
 * reason — never silently dropped, because a transcript with a quiet hole is
 * worse than one that names what it lost.
 */

import { createHash } from "node:crypto";

export const IMPORT_SCHEMA = "dirgha.imported-thread.v1" as const;

export type ImportAgent = "claude-code" | "codex" | "opencode";

export type ImportRole = "user" | "assistant" | "tool" | "system";

export interface ImportedToolCall {
  name: string;
  /** The source agent's call id, when it has one, so calls and outputs pair up. */
  callId: string | null;
  input: unknown;
  output: string | null;
}

export interface ImportedMessage {
  id: string;
  role: ImportRole;
  text: string;
  toolCalls: ImportedToolCall[];
  at: string | null;
}

export interface UnsupportedRecord {
  /** What the source called it, e.g. `claude-code:attachment`. */
  record: string;
  reason: string;
}

export interface ImportedThread {
  schema: typeof IMPORT_SCHEMA;
  /** Stable across runs: derived from the source session and its content. */
  id: string;
  source: {
    agent: ImportAgent;
    sessionId: string;
    path: string;
    title: string | null;
    project: string | null;
    createdAt: string | null;
    updatedAt: string | null;
  };
  messages: ImportedMessage[];
  unsupported: UnsupportedRecord[];
  stats: {
    messages: number;
    toolCalls: number;
    unsupportedRecords: number;
    characters: number;
  };
}

/** JSON with object keys sorted, so the same content always hashes the same. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

/**
 * The identity of an import. Content is part of the hash, so a session that
 * grows after the first import produces a *different* document rather than a
 * silently different thread under the same name — and importing the same bytes
 * twice produces the same id, which is what makes the command idempotent.
 */
export function importedThreadId(agent: ImportAgent, sessionId: string, messages: ImportedMessage[]): string {
  const digest = createHash("sha256")
    .update(stableJson({ agent, sessionId, messages }), "utf8")
    .digest("hex");
  return `imp_${digest.slice(0, 24)}`;
}

/** Build the document, deriving the id and the counts from what was mapped. */
export function buildImportedThread(input: {
  agent: ImportAgent;
  sessionId: string;
  path: string;
  title?: string | null;
  project?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  messages: ImportedMessage[];
  unsupported: UnsupportedRecord[];
}): ImportedThread {
  return {
    schema: IMPORT_SCHEMA,
    id: importedThreadId(input.agent, input.sessionId, input.messages),
    source: {
      agent: input.agent,
      sessionId: input.sessionId,
      path: input.path,
      title: input.title ?? null,
      project: input.project ?? null,
      createdAt: input.createdAt ?? null,
      updatedAt: input.updatedAt ?? null,
    },
    messages: input.messages,
    unsupported: input.unsupported,
    stats: {
      messages: input.messages.length,
      toolCalls: input.messages.reduce((total, message) => total + message.toolCalls.length, 0),
      unsupportedRecords: input.unsupported.length,
      characters: input.messages.reduce((total, message) => total + message.text.length, 0),
    },
  };
}

/** Text from a content block that is either a string or a list of typed parts. */
export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
    if (record.type === "input_text" && typeof record.text === "string") parts.push(record.text);
    if (record.type === "output_text" && typeof record.text === "string") parts.push(record.text);
  }
  return parts.join("\n").trim();
}
