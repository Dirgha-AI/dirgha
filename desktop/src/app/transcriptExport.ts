/**
 * Transcript export: a thread's turns and items as Markdown or JSON.
 *
 * Pure and DOM-free so the format is testable without a renderer; the local
 * file is written by the caller (no cloud handoff target).
 */

import type { Item, Turn } from "../generated/app-server";

export interface TranscriptItem {
  id: string;
  kind: string;
  status: string;
  summary: string;
  createdAt: string;
}

export interface TranscriptTurn {
  turnId: string;
  ordinal: number;
  prompt: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  items: TranscriptItem[];
}

export interface Transcript {
  threadId: string | null;
  title: string;
  exportedAt: string;
  turns: TranscriptTurn[];
}

export interface TranscriptSource {
  threadId?: string | null;
  title?: string;
}

/** Turns in ordinal order with their items attached; orphan items are kept last. */
export function buildTranscript(
  source: TranscriptSource,
  turns: readonly Turn[],
  items: readonly Item[],
  exportedAt: string,
): Transcript {
  const orderedTurns = [...turns].sort((a, b) => a.ordinal - b.ordinal);
  const byTurn = new Map<string, Item[]>();
  for (const item of items) {
    const list = byTurn.get(item.turnId) ?? [];
    list.push(item);
    byTurn.set(item.turnId, list);
  }
  const transcriptTurns: TranscriptTurn[] = orderedTurns.map((turn) => ({
    turnId: turn.id,
    ordinal: turn.ordinal,
    prompt: turn.prompt,
    status: turn.status,
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
    items: (byTurn.get(turn.id) ?? [])
      .filter((item) => item.turnId === turn.id)
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((item) => ({
        id: item.id,
        kind: item.kind,
        status: item.status,
        summary: item.summary,
        createdAt: item.createdAt,
      })),
  }));
  return {
    threadId: source.threadId ?? null,
    title: source.title ?? "Session transcript",
    exportedAt,
    turns: transcriptTurns,
  };
}

function escapeHeading(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The transcript as Markdown: one section per turn, one block per item. */
export function transcriptMarkdown(transcript: Transcript): string {
  const lines: string[] = [
    `# ${escapeHeading(transcript.title)}`,
    "",
    `Exported ${transcript.exportedAt}`,
    "",
  ];
  for (const turn of transcript.turns) {
    lines.push(`## Turn ${turn.ordinal} · ${turn.status}`, "");
    lines.push("**Prompt**", "", turn.prompt, "");
    for (const item of turn.items) {
      lines.push(`### ${item.kind} · ${item.status}`, "", item.summary, "");
    }
  }
  return lines.join("\n");
}

/** The transcript as JSON: valid, stable key order, no Markdown parsing. */
export function transcriptJson(transcript: Transcript): string {
  return `${JSON.stringify(transcript, null, 2)}\n`;
}

export interface TranscriptFile {
  filename: string;
  mimeType: string;
  content: string;
}

/** The file bytes for one export: Markdown or JSON, named from the title. */
export function transcriptFile(
  transcript: Transcript,
  format: "md" | "json",
): TranscriptFile {
  return {
    filename: transcriptFilename(transcript.title, format),
    mimeType: format === "md" ? "text/markdown" : "application/json",
    content:
      format === "md" ? transcriptMarkdown(transcript) : transcriptJson(transcript),
  };
}

/** Save the transcript to a local file (no cloud handoff target). */
export function downloadTranscript(
  transcript: Transcript,
  format: "md" | "json",
): void {
  const file = transcriptFile(transcript, format);
  const href = URL.createObjectURL(
    new Blob([file.content], { type: file.mimeType }),
  );
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = file.filename;
  anchor.rel = "noopener";
  anchor.click();
  URL.revokeObjectURL(href);
}

/** Suggested file name for an exported transcript. */
export function transcriptFilename(
  title: string,
  format: "md" | "json",
): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "session";
  return `transcript-${base}.${format}`;
}
