/**
 * Markdown-aware safe split point finder.
 *
 * Ported from @google/gemini-cli's `markdownUtilities.findLastSafeSplitPoint`.
 * During streaming, when the accumulated text gets large, we split it at
 * safe boundaries and push the older portion into committed history (which
 * lives in Ink's <Static>), keeping only the trailing chunk dynamic.
 *
 * Rules:
 *   1. Never split inside a fenced code block (``` … ```)
 *   2. Prefer paragraph breaks (\n\n) that are not inside code blocks
 *   3. Fall back to returning content.length (no split)
 */

// Maximum characters in the dynamic (live) trailing chunk.
// Beyond this, we force a split to keep the live block small.
export const MAX_LIVE_CHUNK_CHARS = 5000;

/**
 * Characters of live (uncommitted) streaming text that fit inside the
 * current terminal without overflowing the viewport.
 *
 * Ink repaints a full-screen clear whenever the frame is taller than the
 * terminal, which is what produces the double-layer flash during fast
 * streams. Keeping the live tail below the viewport height keeps every
 * frame in the incremental (diff-only) path. Reserve rows for the input
 * box, spinner, status bar and dividers around the live block.
 */
export function liveChunkLimit(
  cols = process.stdout.columns ?? 80,
  rows = process.stdout.rows ?? 24,
): number {
  const usableRows = Math.max(2, rows - 16);
  const charsPerLine = Math.max(20, cols - 4);
  // 0.6 leaves headroom for markdown bullets, wrapping and soft breaks.
  return Math.max(
    120,
    Math.min(MAX_LIVE_CHUNK_CHARS, Math.floor(usableRows * charsPerLine * 0.6)),
  );
}

export function findLastSafeSplitPoint(
  content: string,
  limit: number = MAX_LIVE_CHUNK_CHARS,
): number {
  // Rule 1: if the cursor is inside a fenced code block, split before it.
  const enclosingBlockStart = findEnclosingCodeBlockStart(
    content,
    Math.min(content.length, limit),
  );
  if (enclosingBlockStart !== -1 && enclosingBlockStart <= limit) {
    return enclosingBlockStart;
  }

  // Rule 2: prefer the last \n\n (paragraph break) not inside a code block,
  // searching only inside the allowed window so the split actually bounds
  // the live chunk.
  let searchFrom = Math.min(content.length, limit);
  while (searchFrom >= 0) {
    const dnlIndex = content.lastIndexOf("\n\n", searchFrom);
    if (dnlIndex === -1) break;
    const candidate = dnlIndex + 2; // after the double newline
    if (candidate <= limit && !isIndexInsideCodeBlock(content, candidate)) {
      return candidate;
    }
    searchFrom = dnlIndex - 1;
  }

  // Rule 3: no safe split point found within code blocks — force split
  // at the limit so the live block doesn't grow unbounded
  // and starve the event queue.
  return Math.min(limit, content.length);
}

/**
 * Is the character at `index` inside a fenced code block (``` … ```)?
 */
function isIndexInsideCodeBlock(content: string, index: number): boolean {
  let blockDepth = 0;
  const fencePattern = /^[ \t]*(```)([a-zA-Z0-9+#-]*?)([ \t]*)$/gm;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fencePattern.exec(content)) !== null) {
    const fenceStart = fenceMatch.index;
    if (fenceStart >= index) break;
    const hasLanguage = fenceMatch[2].length > 0;
    // A bare ``` is an opener when blockDepth==0, a closer when blockDepth>0.
    if (hasLanguage || blockDepth === 0) {
      blockDepth++;
    } else {
      blockDepth--;
    }
  }
  return blockDepth > 0;
}

/**
 * Find the start of the innermost fenced code block that contains `cursor`.
 * Returns -1 if `cursor` is not inside any code block.
 */
function findEnclosingCodeBlockStart(content: string, cursor: number): number {
  let blockStart = -1;
  let blockDepth = 0;
  const pattern = /^[ \t]*(```)([a-zA-Z0-9+#-]*?)([ \t]*)$/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    if (match.index >= cursor) break;
    const hasLanguage = match[2].length > 0;
    // A bare ``` is an opener when blockDepth==0, a closer when blockDepth>0.
    if (hasLanguage || blockDepth === 0) {
      if (blockDepth === 0) blockStart = match.index;
      blockDepth++;
    } else {
      blockDepth--;
      if (blockDepth === 0) blockStart = -1;
    }
  }
  return blockDepth > 0 ? blockStart : -1;
}
