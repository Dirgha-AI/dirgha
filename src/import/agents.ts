/**
 * One parser per agent, each turning that agent's on-disk session format into
 * the neutral document. Every parser takes bytes or a path it does not modify
 * and never reads a credential file: only the session store the caller points
 * it at.
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import {
  buildImportedThread,
  textOfContent,
  type ImportedMessage,
  type ImportedThread,
  type ImportedToolCall,
  type UnsupportedRecord,
} from "./document.js";

/** JSONL as records, skipping blank lines and naming the lines that would not parse. */
function parseJsonl(text: string, label: string): { records: Record<string, unknown>[]; broken: UnsupportedRecord[] } {
  const records: Record<string, unknown>[] = [];
  const broken: UnsupportedRecord[] = [];
  let line = 0;
  for (const raw of text.split("\n")) {
    line += 1;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value)) records.push(value as Record<string, unknown>);
      else broken.push({ record: `${label}:line-${line}`, reason: "not a JSON object" });
    } catch {
      broken.push({ record: `${label}:line-${line}`, reason: "invalid JSON" });
    }
  }
  return { records, broken };
}

function isoOrNull(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** CLI import source: sessions live at `~/.claude/projects/<slug>/<sessionId>.jsonl`. */
export function parseClaudeSession(text: string, path: string): ImportedThread {
  const { records, broken } = parseJsonl(text, "claude-code");
  const messages: ImportedMessage[] = [];
  const unsupported: UnsupportedRecord[] = [...broken];
  const callsById = new Map<string, ImportedToolCall>();
  let sessionId = basename(path).replace(/\.jsonl$/i, "");
  let title: string | null = null;
  let project: string | null = null;
  let createdAt: string | null = null;
  let updatedAt: string | null = null;

  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "unknown";
    const at = isoOrNull(record.timestamp);
    if (at) {
      createdAt = createdAt ?? at;
      updatedAt = at;
    }
    if (typeof record.sessionId === "string" && record.sessionId) sessionId = record.sessionId;
    if (typeof record.cwd === "string" && record.cwd) project = record.cwd;

    if (type === "ai-title" || type === "custom-title") {
      const named = record.aiTitle ?? record.title ?? record.customTitle ?? record.name;
      if (typeof named === "string") title = named;
      continue;
    }
    if (type !== "user" && type !== "assistant" && type !== "system") {
      unsupported.push({ record: `claude-code:${type}`, reason: "no message content in this record type" });
      continue;
    }
    const message = asRecord(record.message);
    const content = message?.content ?? record.content;
    const blocks = Array.isArray(content) ? content.map(asRecord).filter((block): block is Record<string, unknown> => block !== null) : [];
    const toolCalls: ImportedToolCall[] = [];

    for (const block of blocks) {
      if (block.type === "tool_use") {
        const call: ImportedToolCall = {
          name: typeof block.name === "string" ? block.name : "unknown",
          callId: typeof block.id === "string" ? block.id : null,
          input: block.input ?? null,
          output: null,
        };
        toolCalls.push(call);
        if (call.callId) callsById.set(call.callId, call);
      }
      if (block.type === "tool_result") {
        const target = typeof block.tool_use_id === "string" ? callsById.get(block.tool_use_id) : undefined;
        if (target) target.output = textOfContent(block.content) || null;
        else toolCalls.push({ name: "tool_result", callId: typeof block.tool_use_id === "string" ? block.tool_use_id : null, input: null, output: textOfContent(block.content) || null });
      }
    }

    const role = type === "system" ? "system" : type === "assistant" ? "assistant" : "user";
    const text = textOfContent(content);
    if (!text && toolCalls.length === 0) {
      // A row of tool results that all paired with their calls carries nothing
      // of its own: the output already sits on the call, so it is mapped, not lost.
      const resultsOnly = blocks.length > 0 && blocks.every((block) => block.type === "tool_result");
      if (!resultsOnly) unsupported.push({ record: `claude-code:${type}-empty`, reason: "record carried no text and no tool call" });
      continue;
    }
    messages.push({
      id: typeof record.uuid === "string" ? record.uuid : `${type}-${messages.length}`,
      role,
      text,
      toolCalls,
      at,
    });
  }

  return buildImportedThread({ agent: "claude-code", sessionId, path, title, project, createdAt, updatedAt, messages, unsupported });
}

/** CLI import source: sessions live at `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl[.zst]`. */
export function parseCodexSession(input: Buffer | string, path: string): ImportedThread {
  const raw = Buffer.isBuffer(input) ? input : readFileSync(input);
  const text = /\.zst$/i.test(path) ? zstdDecompressSync(raw).toString("utf8") : raw.toString("utf8");
  const { records, broken } = parseJsonl(text, "codex");
  const messages: ImportedMessage[] = [];
  const unsupported: UnsupportedRecord[] = [...broken];
  const callsById = new Map<string, ImportedToolCall>();
  const fileName = basename(path);
  let sessionId = (/rollout-.*-([0-9a-f-]{36})/i.exec(fileName)?.[1] ?? fileName.replace(/\.jsonl(\.zst)?$/i, ""));
  let project: string | null = null;
  let createdAt: string | null = null;
  let updatedAt: string | null = null;

  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "unknown";
    const at = isoOrNull(record.timestamp);
    if (at) {
      createdAt = createdAt ?? at;
      updatedAt = at;
    }
    const payload = asRecord(record.payload) ?? asRecord(record);

    if (type === "session_meta") {
      if (typeof payload?.id === "string" && payload.id) sessionId = payload.id;
      if (typeof payload?.cwd === "string" && payload.cwd) project = payload.cwd;
      if (!createdAt) createdAt = isoOrNull(payload?.timestamp);
      continue;
    }
    if (type === "turn_context") {
      if (typeof payload?.cwd === "string" && payload.cwd) project = project ?? payload.cwd;
      unsupported.push({ record: "codex:turn_context", reason: "per-turn model and cwd metadata, not a message" });
      continue;
    }
    if (type !== "response_item") {
      unsupported.push({ record: `codex:${type}`, reason: "no message content in this record type" });
      continue;
    }

    const payloadType = typeof payload?.type === "string" ? payload.type : "unknown";
    if (payloadType === "message") {
      const role = payload?.role === "assistant" ? "assistant" : payload?.role === "system" ? "system" : "user";
      const text = Array.isArray(payload?.content) ? textOfContent(payload.content) : textOfContent(payload?.content ?? payload?.text);
      if (!text) {
        unsupported.push({ record: "codex:message-empty", reason: "message carried no text" });
        continue;
      }
      messages.push({ id: `${type}-${messages.length}`, role, text, toolCalls: [], at });
      continue;
    }
    if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      const call: ImportedToolCall = {
        name: typeof payload?.name === "string" ? payload.name : "unknown",
        callId: typeof payload?.call_id === "string" ? payload.call_id : null,
        input: payload?.arguments ?? payload?.input ?? null,
        output: null,
      };
      if (call.callId) callsById.set(call.callId, call);
      messages.push({ id: `${type}-${messages.length}`, role: "assistant", text: "", toolCalls: [call], at });
      continue;
    }
    if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
      const callId = typeof payload?.call_id === "string" ? payload.call_id : null;
      const output = textOfContent(payload?.output ?? payload?.result) || (typeof payload?.output === "string" ? payload.output : "");
      const target = callId ? callsById.get(callId) : undefined;
      if (target) target.output = output || null;
      else messages.push({ id: `${type}-${messages.length}`, role: "tool", text: output, toolCalls: [], at });
      continue;
    }
    unsupported.push({ record: `codex:response_item:${payloadType}`, reason: "no text or tool call mapped for this item type" });
  }

  return buildImportedThread({ agent: "codex", sessionId, path, project, createdAt, updatedAt, messages, unsupported });
}

/** OpenCode: `~/.local/share/opencode/opencode.db`, read-only. */
export function parseOpencodeSession(dbPath: string, sessionId?: string): ImportedThread {
  if (!existsSync(dbPath)) throw new Error(`OpenCode database not found at ${dbPath}`);
  // Loaded here rather than at module scope: node:sqlite is experimental, and importing it
  // eagerly made every CLI command print "ExperimentalWarning: SQLite is an experimental
  // feature" even when it never opened a database.
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = (name: string): boolean =>
      Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    // OpenCode 1.19+ stores sessions in `session` + `message` + `part`; older
    // databases use `session_v2` + `session_message` + `session_part`.
    const legacy = hasTable("session_v2");
    if (!legacy && !hasTable("session")) {
      throw new Error(`OpenCode database at ${dbPath} has neither a session_v2 nor a session table`);
    }
    const session = (
      legacy
        ? sessionId
          ? db.prepare("SELECT id,title,directory,time_created,time_updated FROM session_v2 WHERE id = ?").get(sessionId)
          : db.prepare("SELECT id,title,directory,time_created,time_updated FROM session_v2 ORDER BY time_updated DESC LIMIT 1").get()
        : sessionId
          ? db.prepare("SELECT id,title,directory,time_created,time_updated FROM session WHERE id = ?").get(sessionId)
          : db.prepare("SELECT id,title,directory,time_created,time_updated FROM session ORDER BY time_updated DESC LIMIT 1").get()
    ) as Record<string, unknown> | undefined;
    if (!session) throw new Error(sessionId ? `OpenCode session ${sessionId} not found` : legacy ? "OpenCode database holds no session_v2 rows" : "OpenCode database holds no session rows");

    let rows: Record<string, unknown>[];
    let parts: Record<string, unknown>[];
    if (legacy) {
      rows = db
        .prepare("SELECT id,type,seq,time_created,data FROM session_message WHERE session_id = ? ORDER BY seq ASC")
        .all(String(session.id)) as Record<string, unknown>[];
      parts = db
        .prepare("SELECT message_id,ordinal,type,call_id,data FROM session_part WHERE session_id = ? ORDER BY ordinal ASC")
        .all(String(session.id)) as Record<string, unknown>[];
    } else {
      const messageRows = db
        .prepare("SELECT id,data,time_created FROM message WHERE session_id = ? ORDER BY time_created ASC")
        .all(String(session.id)) as Record<string, unknown>[];
      rows = messageRows.map((row) => {
        const data = asRecord(typeof row.data === "string" ? safeParse(row.data) : row.data) ?? {};
        return { id: row.id, type: typeof data.role === "string" ? data.role : "unknown", time_created: row.time_created, data: row.data };
      });
      const partRows = db
        .prepare("SELECT message_id,data FROM part WHERE session_id = ? ORDER BY time_created ASC")
        .all(String(session.id)) as Record<string, unknown>[];
      parts = partRows.map((part) => {
        const data = asRecord(typeof part.data === "string" ? safeParse(part.data) : part.data) ?? {};
        return {
          message_id: part.message_id,
          type: typeof data.type === "string" ? data.type : undefined,
          call_id: typeof data.callID === "string" ? data.callID : undefined,
          data: part.data,
        };
      });
    }
    const partsByMessage = new Map<string, Record<string, unknown>[]>();
    for (const part of parts) {
      const key = String(part.message_id);
      const list = partsByMessage.get(key) ?? [];
      list.push(part);
      partsByMessage.set(key, list);
    }

    const messages: ImportedMessage[] = [];
    const unsupported: UnsupportedRecord[] = [];
    let createdAt: string | null = isoOrNull(session.time_created);
    let updatedAt: string | null = isoOrNull(session.time_updated);

    for (const row of rows) {
      const type = String(row.type);
      const data = asRecord(typeof row.data === "string" ? safeParse(row.data) : row.data) ?? {};
      const at = isoOrNull((asRecord(data.time)?.created) ?? row.time_created);
      if (at) {
        createdAt = createdAt && createdAt < at ? createdAt : createdAt ?? at;
        updatedAt = at;
      }
      if (type !== "user" && type !== "assistant") {
        unsupported.push({ record: `opencode:session_message:${type}`, reason: "not a user or assistant message" });
        continue;
      }

      const toolCalls: ImportedToolCall[] = [];
      let text = "";
      const ownParts = partsByMessage.get(String(row.id)) ?? [];
      if (ownParts.length > 0) {
        const texts: string[] = [];
        for (const part of ownParts) {
          const partData = asRecord(typeof part.data === "string" ? safeParse(part.data) : part.data) ?? {};
          const partType = String(part.type ?? partData.type ?? "");
          if (partType === "text" && typeof partData.text === "string") texts.push(partData.text);
          else if (partType === "tool") {
            // A tool part keeps its result in state: input on the way in,
            // content or output on the way back. Nothing lives at the top level.
            const state = asRecord(partData.state) ?? {};
            toolCalls.push({
              name: typeof partData.name === "string" ? partData.name : typeof partData.tool === "string" ? partData.tool : "unknown",
              callId: typeof part.call_id === "string" ? part.call_id : typeof partData.id === "string" ? partData.id : null,
              input: state.input ?? partData.input ?? null,
              output: Array.isArray(state.content) ? textOfContent(state.content) || null : typeof state.output === "string" ? state.output : null,
            });
          } else if (partType === "reasoning" || partType === "step-start" || partType === "step-finish" || partType === "snapshot") {
            unsupported.push({ record: `opencode:session_part:${partType}`, reason: "bookkeeping part, no message text" });
          }
        }
        text = texts.join("\n").trim();
      } else if (type === "user") {
        text = textOfContent(data.content ?? data.text);
      } else {
        const content = Array.isArray(data.content) ? data.content.map(asRecord).filter((block): block is Record<string, unknown> => block !== null) : [];
        const texts: string[] = [];
        for (const block of content) {
          if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
          else if (block.type === "tool_use" || block.type === "tool") {
            toolCalls.push({
              name: typeof block.name === "string" ? block.name : "unknown",
              callId: typeof block.id === "string" ? block.id : null,
              input: block.input ?? null,
              output: typeof block.output === "string" ? block.output : null,
            });
          }
        }
        text = texts.join("\n").trim();
      }

      if (!text && toolCalls.length === 0) {
        unsupported.push({ record: `opencode:session_message:${type}-empty`, reason: "message carried no text and no tool call" });
        continue;
      }
      messages.push({ id: String(row.id), role: type === "assistant" ? "assistant" : "user", text, toolCalls, at });
    }

    return buildImportedThread({
      agent: "opencode",
      sessionId: String(session.id),
      path: dbPath,
      title: typeof session.title === "string" ? session.title : null,
      project: typeof session.directory === "string" ? session.directory : null,
      createdAt,
      updatedAt,
      messages,
      unsupported,
    });
  } finally {
    db.close();
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
