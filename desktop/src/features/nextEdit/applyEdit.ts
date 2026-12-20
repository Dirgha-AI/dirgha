/**
 * Pure range application for an accepted next-edit suggestion.
 *
 * The UI only calls this from an explicit accept; tests assert that typing or
 * dismissing never mutates the draft.
 */

import type { SuggestedEdit } from "./types";

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

/** Convert a 1-based line/column pair to a string offset (clamped). */
export function offsetAt(
  content: string,
  line: number,
  column: number,
): number {
  const lines = content.split("\n");
  const safeLine = clamp(line, 1, Math.max(1, lines.length));
  let offset = 0;
  for (let index = 0; index < safeLine - 1; index += 1) {
    offset += (lines[index]?.length ?? 0) + 1;
  }
  const lineLength = lines[safeLine - 1]?.length ?? 0;
  return offset + clamp(column - 1, 0, lineLength);
}

export function applySuggestedEdit(
  content: string,
  edit: SuggestedEdit,
): string {
  const start = offsetAt(content, edit.startLine, edit.startColumn);
  const end = offsetAt(content, edit.endLine, edit.endColumn);
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  return content.slice(0, from) + edit.newText + content.slice(to);
}
