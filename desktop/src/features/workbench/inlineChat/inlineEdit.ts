/**
 * Inline editor chat: the request/response seam between the popover and a
 * model.
 *
 * The popover never talks to a model directly. It captures the editor
 * context once (document, selection, cursor), asks an injected
 * `InlineEditAdapter` for a replacement, streams the answer into the diff
 * preview, and only writes to the editor when the reader accepts. The
 * adapter is a plain function so tests drive the whole flow with a fake
 * that delivers chunks on demand, and the runtime-backed adapter (one
 * ephemeral read-only Session per request) plugs in without the UI knowing.
 */

export interface InlineSelection {
  /** UTF-16 offset into the document, inclusive. */
  start: number;
  /** UTF-16 offset into the document, exclusive. */
  end: number;
}

/** What the editor looked like when the popover opened. */
export interface InlineEditContext {
  document: string;
  /** The selection, or null when only the cursor is set. */
  selection: InlineSelection | null;
  cursor: number;
  filePath: string;
  language: string;
  /** Viewport coordinates of the selection/cursor, when the editor knows them. */
  anchor?: { top: number; left: number } | null;
}

/** The context plus the prompt and the range the proposal replaces. */
export interface InlineEditRequest extends InlineEditContext {
  prompt: string;
  selectedText: string;
  editRange: InlineSelection;
}

export interface InlineEditStream {
  signal: AbortSignal;
  /** Called with each piece of the answer, in order, as it arrives. */
  onChunk(text: string): void;
}

/**
 * Produce the replacement text for the request's edit range. Resolves with
 * the complete proposal (the authoritative final text) and reports partial
 * text through `onChunk` while it runs. Rejecting or aborting leaves the
 * document untouched.
 */
export type InlineEditAdapter = (
  request: InlineEditRequest,
  stream: InlineEditStream,
) => Promise<string>;

/** The edit the reader accepted, and the document it was prepared against. */
export interface InlineEditResult {
  range: InlineSelection;
  text: string;
  document: string;
}

export function clampOffset(document: string, offset: number): number {
  return Math.max(0, Math.min(document.length, Math.trunc(offset)));
}

export function clampSelection(
  document: string,
  selection: InlineSelection | null,
): InlineSelection | null {
  if (!selection) return null;
  const start = clampOffset(document, Math.min(selection.start, selection.end));
  const end = clampOffset(document, Math.max(selection.start, selection.end));
  return { start, end };
}

/** Start and end of the line containing `offset` (end excludes the newline). */
export function lineBoundsAt(document: string, offset: number): InlineSelection {
  const clamped = clampOffset(document, offset);
  let start = clamped;
  while (start > 0 && document[start - 1] !== "\n") start -= 1;
  let end = clamped;
  while (end < document.length && document[end] !== "\n") end += 1;
  return { start, end };
}

/**
 * The range a proposal replaces: the selection when there is one; otherwise
 * the current line when it has content, or an insertion point at the cursor
 * on a blank line.
 */
export function editRangeFor(
  context: Pick<InlineEditContext, "document" | "selection" | "cursor">,
): InlineSelection {
  const selection = clampSelection(context.document, context.selection);
  if (selection && selection.end > selection.start) return selection;
  const line = lineBoundsAt(context.document, context.cursor);
  const content = context.document.slice(line.start, line.end);
  if (content.trim() === "") {
    const cursor = clampOffset(context.document, context.cursor);
    return { start: cursor, end: cursor };
  }
  return line;
}

const CONTEXT_LINES = 120;
const MAX_PROMPT_DOCUMENT_CHARS = 24_000;

function numbered(lines: string[], firstLine: number): string {
  return lines
    .map((line, index) => `${firstLine + index}: ${line}`)
    .join("\n");
}

/**
 * The model prompt: the instruction, the exact target range, and bounded
 * surrounding context. Exported so the runtime adapter and its tests share
 * one wording.
 */
export function buildInlineEditPrompt(request: InlineEditRequest): string {
  const { document, editRange, prompt, filePath, language } = request;
  const target = document.slice(editRange.start, editRange.end);
  const rangeStartLine =
    document.slice(0, editRange.start).split("\n").length;
  const rangeLineCount = Math.max(1, target.split("\n").length);

  let contextBlock: string;
  if (document.length <= MAX_PROMPT_DOCUMENT_CHARS) {
    contextBlock = numbered(document.split("\n"), 1);
  } else {
    const path = document.split("\n");
    const first = Math.max(1, rangeStartLine - CONTEXT_LINES);
    const last = Math.min(path.length, rangeStartLine + rangeLineCount + CONTEXT_LINES);
    contextBlock = [
      first > 1 ? `… lines 1-${first - 1} omitted …` : null,
      numbered(path.slice(first - 1, last), first),
      last < path.length ? `… lines ${last + 1}-${path.length} omitted …` : null,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "You are the inline editor inside a code editor.",
    "Rewrite the target range and reply with the replacement text only.",
    "Rules:",
    "- Return only the replacement for the target range; keep the surrounding code intact.",
    "- No explanation, no preamble, and no markdown fence unless the replacement is markdown.",
    "- Preserve indentation and line endings of the surrounding file.",
    `File: ${filePath} (${language || "plaintext"})`,
    `Target range: lines ${rangeStartLine}-${rangeStartLine + rangeLineCount - 1}`,
    "Document (numbered):",
    contextBlock,
    "Target range text:",
    "<<<",
    target,
    ">>>",
    `Instruction: ${prompt}`,
  ].join("\n");
}

/**
 * The proposal from a streamed answer: the first fenced block when the model
 * wrapped its code anyway, else the text with surrounding blank lines
 * trimmed. An unclosed fence (still streaming) yields everything after the
 * opening fence, so the preview grows naturally.
 */
export function extractProposal(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const opening = /^[ \t]*```[^\n]*\n/m.exec(normalized);
  if (!opening) return normalized.replace(/^\n+/, "").replace(/[ \t\n]+$/, "");
  const rest = normalized.slice(opening.index + opening[0].length);
  const closing = /^[ \t]*```[ \t]*$/m.exec(rest);
  const body = closing ? rest.slice(0, closing.index) : rest;
  return body.replace(/^\n+/, "").replace(/\n+$/, "");
}
