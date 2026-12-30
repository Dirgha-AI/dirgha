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
 *   3. Fall back to a forced cut at the requested limit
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

/**
 * Maximum lines of live (uncommitted) streaming text that fit inside the
 * terminal above the fixed chrome (input box, spinner, status bar, dividers).
 * A character budget alone does not bound the frame height: logs and code
 * are newline-dense and can render far taller than their character count.
 */
export function liveRowLimit(rows = process.stdout.rows ?? 24): number {
  return Math.max(2, rows - 12);
}

/** Number of display lines in `text` (newline count + 1). */
export function countLines(text: string): number {
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  return n;
}

/**
 * Index at which the text must be cut so the trailing piece has at most
 * `maxLines` lines. Returns 0 when the text already fits.
 */
export function cutForLineLimit(text: string, maxLines: number): number {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return 0;
  let idx = 0;
  const drop = lines.length - maxLines;
  for (let i = 0; i < drop; i++) idx += lines[i]!.length + 1;
  return idx;
}

export interface LiveTextSplit {
  /** Older chunks to commit into <Static> history, in order. */
  committed: string[];
  /** Trailing chunk that stays live (fits within both limits). */
  pending: string;
}

/**
 * Split live streaming text into committed history plus a trailing chunk
 * that fits the terminal — bounding both characters (`charLimit`) and rows
 * (`maxLines`) so Ink never renders a frame taller than the viewport.
 * Always makes progress (a forced cut when no safe boundary exists).
 */
export function splitLiveText(
  content: string,
  charLimit: number = liveChunkLimit(),
  maxLines: number = liveRowLimit(),
): LiveTextSplit {
  const committed: string[] = [];
  let pending = content;
  let guard = 0;
  while (
    (pending.length > charLimit || countLines(pending) > maxLines) &&
    guard++ < 500
  ) {
    let cut = 0;
    if (pending.length > charLimit) {
      cut = Math.min(charLimit, pending.length);
      const safe = findLastSafeSplitPoint(pending, charLimit);
      if (safe > 0 && safe < pending.length) cut = safe;
    }
    if (countLines(pending) > maxLines) {
      let lineCut = cutForLineLimit(pending, maxLines);
      // A cut inside a fence reopens the fence on the tail, which adds one
      // line — leave room for it so the tail still fits `maxLines`.
      if (lineCut > 0 && fenceOpenerAt(pending, lineCut) !== null) {
        lineCut = cutForLineLimit(pending, Math.max(1, maxLines - 1));
      }
      if (lineCut > cut) cut = lineCut;
    }
    if (cut <= 0 || cut >= pending.length) {
      cut = Math.min(Math.max(1, charLimit), pending.length - 1);
    }
    let head = pending.slice(0, cut).trimEnd();
    let tail = pending.slice(cut);
    // A forced cut can land inside a fenced code block. Close the fence in
    // the committed chunk and reopen it in the pending tail so neither half
    // renders as broken markdown.
    const fenceOpener = fenceOpenerAt(pending, cut);
    if (fenceOpener !== null) {
      const ticks = /`+/.exec(fenceOpener)?.[0] ?? "```";
      head = `${head}\n${ticks}`;
      tail = `${fenceOpener}\n${tail}`;
    }
    pending = tail;
    if (head.length > 0) committed.push(head);
  }
  return { committed, pending };
}

/**
 * The opening fence line (e.g. "```ts") of the code block that contains
 * `index`, or null when `index` is outside a fenced block.
 */
function fenceOpenerAt(content: string, index: number): string | null {
  const start = findEnclosingCodeBlockStart(content, index);
  if (start === -1) return null;
  const newline = content.indexOf("\n", start);
  const end = newline === -1 ? content.length : newline;
  return content.slice(start, end).trimEnd();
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
