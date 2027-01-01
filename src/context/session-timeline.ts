/**
 * Session timeline and full-text find (parity S-14).
 *
 * Pure builders over parsed session entries (`parseSessionEntries`): the
 * timeline lists every meaningful entry with its timestamp, and find returns
 * the messages whose text contains the query with a short snippet around it.
 */

import type { SessionEntry } from "./session.js";

export interface TimelineItem {
  ts: string;
  kind: string;
  role?: string;
  preview: string;
}

export interface SessionFindHit {
  sessionId: string;
  ts: string;
  role: string;
  snippet: string;
}

function clip(text: string, max = 100): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Text of a message's content (string or content parts). */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") parts.push(part);
    else if (typeof part === "object" && part !== null) {
      const p = part as Record<string, unknown>;
      if (typeof p["text"] === "string") parts.push(p["text"]);
    }
  }
  return parts.join(" ");
}

export function buildSessionTimeline(
  entries: readonly SessionEntry[],
  limit?: number,
): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (const entry of entries) {
    switch (entry.type) {
      case "message":
        items.push({
          ts: entry.ts,
          kind: "message",
          role: entry.message.role,
          preview: clip(messageText(entry.message.content)),
        });
        break;
      case "title":
        items.push({ ts: entry.ts, kind: "title", preview: entry.title });
        break;
      case "branch":
        items.push({ ts: entry.ts, kind: "branch", preview: `${entry.name} (parent ${entry.parentId})` });
        break;
      case "model_change":
        items.push({ ts: entry.ts, kind: "model", preview: `${entry.from} → ${entry.to}` });
        break;
      case "compaction":
        items.push({ ts: entry.ts, kind: "compaction", preview: clip(entry.summary) });
        break;
      case "checkpoint":
        items.push({ ts: entry.ts, kind: "checkpoint", preview: clip(entry.label ?? entry.checkpointId) });
        break;
      case "usage":
        items.push({
          ts: entry.ts,
          kind: "usage",
          preview: `${entry.usage.inputTokens} in / ${entry.usage.outputTokens} out`,
        });
        break;
      case "system":
        items.push({ ts: entry.ts, kind: "system", preview: entry.event });
        break;
    }
  }
  return limit !== undefined && limit >= 0 ? items.slice(-limit) : items;
}

function snippetAround(text: string, index: number, query: string): string {
  const start = Math.max(0, index - 30);
  const end = Math.min(text.length, index + query.length + 30);
  return `${start > 0 ? "…" : ""}${clip(text.slice(start, end), 90)}${end < text.length ? "…" : ""}`;
}

/** Case-insensitive search over a session's message text. */
export function findInEntries(
  sessionId: string,
  entries: readonly SessionEntry[],
  query: string,
  limit = 20,
): SessionFindHit[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];
  const hits: SessionFindHit[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const text = messageText(entry.message.content);
    const index = text.toLowerCase().indexOf(needle);
    if (index === -1) continue;
    hits.push({
      sessionId,
      ts: entry.ts,
      role: entry.message.role,
      snippet: snippetAround(text, index, query.trim()),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}
