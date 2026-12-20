/**
 * Block-level markdown parser.
 *
 * Walks the input line-by-line through a tiny state machine and emits
 * a flat array of typed blocks. Block types match what the renderer
 * understands (headings, paragraphs, code fences, ordered/unordered
 * list items, horizontal rules, tables, blockquotes).
 *
 * Incremental mode (`IncrementalParser`) caches every block except the
 * trailing one and, on append-only updates, re-parses only the trailing
 * block's raw text plus the new delta. Prefix block objects keep their
 * identity so memoised renderers skip them.
 */

export type Block =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "code"; lang: string | null; lines: string[] }
  | { kind: "list"; ordered: boolean; items: ListItem[] }
  | { kind: "rule" }
  | {
      kind: "table";
      headers: string[];
      rows: string[][];
      align: Array<"left" | "right" | "center" | null>;
    }
  | { kind: "blockquote"; text: string }
  | { kind: "blank" };

export interface ListItem {
  /** Indentation depth (column where the marker started). */
  depth: number;
  /** Bullet char for unordered (-, *, +) or string number for ordered (`1`, `2`). */
  marker: string;
  text: string;
}

export interface IncrementalParserStats {
  fullParses: number;
  incrementalParses: number;
  /** Total characters re-parsed across all parse calls. */
  reparsedChars: number;
  /** Characters re-parsed by the most recent parse call. */
  lastReparsedChars: number;
  /** Length of the text passed to the most recent parse call. */
  lastTextChars: number;
  /** True when the most recent parse was a full re-parse. */
  lastWasFull: boolean;
  blockCount: number;
}

/**
 * Incremental parser — reuse cached prefix blocks when text only appends.
 *
 * Only the last block can change when text is appended (a paragraph,
 * list, code fence, table, blockquote or blank run may all be extended).
 * We keep `stableBlocks` (everything before the last block) plus the raw
 * start offset of the trailing block, and re-parse only from that offset.
 */
export class IncrementalParser {
  private lastText = "";
  private stableBlocks: Block[] = [];
  private tailStart = 0;
  private cachedBlocks: Block[] = [];
  private stats: IncrementalParserStats = {
    fullParses: 0,
    incrementalParses: 0,
    reparsedChars: 0,
    lastReparsedChars: 0,
    lastTextChars: 0,
    lastWasFull: true,
    blockCount: 0,
  };

  parse(text: string): Block[] {
    if (!text) {
      this.reset();
      return [];
    }

    if (text === this.lastText) return this.cachedBlocks;

    const isAppend = this.lastText.length > 0 && text.startsWith(this.lastText);
    if (!isAppend) {
      this.fullParse(text);
      return this.cachedBlocks;
    }

    const tailText = text.slice(this.tailStart);
    const { blocks: tailBlocks, starts } = parseBlocks(tailText, true);
    this.stats.incrementalParses += 1;
    this.stats.lastWasFull = false;
    this.stats.lastReparsedChars = tailText.length;
    this.stats.lastTextChars = text.length;
    this.stats.reparsedChars += tailText.length;

    if (tailBlocks.length === 0) {
      this.lastText = text;
      this.cachedBlocks = [...this.stableBlocks];
      this.stats.blockCount = this.cachedBlocks.length;
      return this.cachedBlocks;
    }

    // Every block in the tail except the last is now final for this text;
    // only the last block can still be extended by the next delta.
    const newStable =
      tailBlocks.length > 1 ? tailBlocks.slice(0, -1) : [];
    const lastBlock = tailBlocks[tailBlocks.length - 1]!;
    const lastStart = starts[starts.length - 1] ?? 0;
    this.stableBlocks = [...this.stableBlocks, ...newStable];
    this.tailStart = this.tailStart + lastStart;
    this.lastText = text;
    this.cachedBlocks = [...this.stableBlocks, lastBlock];
    this.stats.blockCount = this.cachedBlocks.length;
    return this.cachedBlocks;
  }

  private fullParse(text: string): void {
    const { blocks, starts } = parseBlocks(text);
    this.stats.fullParses += 1;
    this.stats.lastWasFull = true;
    this.stats.lastReparsedChars = text.length;
    this.stats.lastTextChars = text.length;
    this.stats.reparsedChars += text.length;
    this.lastText = text;
    if (blocks.length === 0) {
      this.stableBlocks = [];
      this.tailStart = 0;
      this.cachedBlocks = [];
      this.stats.blockCount = 0;
      return;
    }
    this.stableBlocks = blocks.slice(0, -1);
    this.tailStart = starts[starts.length - 1] ?? 0;
    this.cachedBlocks = [...this.stableBlocks, blocks[blocks.length - 1]!];
    this.stats.blockCount = this.cachedBlocks.length;
  }

  reset(): void {
    this.lastText = "";
    this.stableBlocks = [];
    this.tailStart = 0;
    this.cachedBlocks = [];
    this.stats.blockCount = 0;
  }

  getStats(): IncrementalParserStats {
    return { ...this.stats };
  }
}

const HEADING = /^ *(#{1,4}) +(.*)/;
const FENCE = /^ *(`{3,}|~{3,}) *(\w*?) *$/;
const UL_ITEM = /^([ \t]*)([-*+]) +(.*)/;
const OL_ITEM = /^([ \t]*)(\d+)\. +(.*)/;
const HR = /^ *([-*_] *){3,} *$/;
const TABLE_ROW = /^\s*\|(.+)\|\s*$/;
const TABLE_SEP = /^\s*\|?\s*(:?-+:?)\s*(\|\s*(:?-+:?)\s*)+\|?\s*$/;
const BLOCKQUOTE = /^ *> ?(.*)/;

export function parse(text: string): Block[] {
  return parseBlocks(text).blocks;
}

function parseBlocks(
  text: string,
  preserveLeadingBlank = false,
): { blocks: Block[]; starts: number[] } {
  if (!text) return { blocks: [], starts: [] };
  const lines = text.split(/\r?\n/);
  // A trailing newline terminates the last line; it does not create an
  // extra blank line. Dropping that artefact keeps streaming parses stable
  // (a paragraph followed by "\n" must not gain a spurious blank block).
  if (
    lines.length > 1 &&
    lines[lines.length - 1] === "" &&
    (text.endsWith("\n") || text.endsWith("\r"))
  ) {
    lines.pop();
  }
  const lineStarts: number[] = [];
  {
    let pos = 0;
    for (let i = 0; i < lines.length; i++) {
      lineStarts.push(pos);
      pos += lines[i]!.length;
      if (i < lines.length - 1) {
        if (text[pos] === "\r" && text[pos + 1] === "\n") pos += 2;
        else if (text[pos] === "\n" || text[pos] === "\r") pos += 1;
      }
    }
  }
  const out: Block[] = [];
  const starts: number[] = [];
  const push = (block: Block, lineIndex: number): void => {
    out.push(block);
    starts.push(lineStarts[lineIndex] ?? 0);
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const startLine = i;

    // Blank line.
    if (line.trim() === "") {
      // Coalesce runs of blanks into a single block.
      if (
        (out.length > 0 || preserveLeadingBlank) &&
        (out.length === 0 || out[out.length - 1]!.kind !== "blank")
      ) {
        push({ kind: "blank" }, startLine);
      }
      i += 1;
      continue;
    }

    // Code fence.
    const fenceM = line.match(FENCE);
    if (fenceM) {
      const fence = fenceM[1]!;
      const lang = fenceM[2] || null;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeM = lines[i]!.match(FENCE);
        if (
          closeM &&
          closeM[1]!.startsWith(fence[0]!) &&
          closeM[1]!.length >= fence.length
        ) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]!);
        i += 1;
      }
      push({ kind: "code", lang, lines: codeLines }, startLine);
      continue;
    }

    // Heading.
    const headingM = line.match(HEADING);
    if (headingM) {
      const level = Math.min(4, headingM[1]!.length) as 1 | 2 | 3 | 4;
      push({ kind: "heading", level, text: headingM[2]! }, startLine);
      i += 1;
      continue;
    }

    // Horizontal rule.
    if (HR.test(line)) {
      push({ kind: "rule" }, startLine);
      i += 1;
      continue;
    }

    // Table — needs a separator on the next line.
    const headerM = line.match(TABLE_ROW);
    const next = lines[i + 1];
    if (headerM && next && TABLE_SEP.test(next)) {
      const headers = splitRow(headerM[1]!);
      const align = parseAlign(next);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowM = lines[i]!.match(TABLE_ROW);
        if (!rowM) break;
        rows.push(splitRow(rowM[1]!));
        i += 1;
      }
      push({ kind: "table", headers, rows, align }, startLine);
      continue;
    }

    // Blockquote.
    if (BLOCKQUOTE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length) {
        const m = lines[i]!.match(BLOCKQUOTE);
        if (!m) break;
        buf.push(m[1]!);
        i += 1;
      }
      push({ kind: "blockquote", text: buf.join("\n") }, startLine);
      continue;
    }

    // List (unordered or ordered).
    if (UL_ITEM.test(line) || OL_ITEM.test(line)) {
      const { items, ordered, consumed } = consumeList(lines, i);
      push({ kind: "list", ordered, items }, startLine);
      i += consumed;
      continue;
    }

    // Paragraph — gather until blank, fence, heading, list, hr, table.
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next2 = lines[i]!;
      if (
        next2.trim() === "" ||
        FENCE.test(next2) ||
        HEADING.test(next2) ||
        HR.test(next2) ||
        UL_ITEM.test(next2) ||
        OL_ITEM.test(next2) ||
        BLOCKQUOTE.test(next2) ||
        (TABLE_ROW.test(next2) && lines[i + 1] && TABLE_SEP.test(lines[i + 1]!))
      ) {
        break;
      }
      paraLines.push(next2);
      i += 1;
    }
    push({ kind: "paragraph", text: paraLines.join("\n") }, startLine);
  }

  return { blocks: out, starts };
}

function consumeList(
  lines: string[],
  start: number,
): { items: ListItem[]; ordered: boolean; consumed: number } {
  const items: ListItem[] = [];
  const first = lines[start]!;
  const ordered = OL_ITEM.test(first);

  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    const ulM = ordered ? null : line.match(UL_ITEM);
    const olM = ordered ? line.match(OL_ITEM) : null;
    if (ulM) {
      items.push({ depth: ulM[1]!.length, marker: ulM[2]!, text: ulM[3]! });
      i += 1;
    } else if (olM) {
      items.push({ depth: olM[1]!.length, marker: olM[2]!, text: olM[3]! });
      i += 1;
    } else {
      break;
    }
  }
  return { items, ordered, consumed: i - start };
}

function splitRow(inner: string): string[] {
  return inner.split("|").map((c) => c.trim());
}

function parseAlign(sep: string): Array<"left" | "right" | "center" | null> {
  return sep
    .replace(/^\s*\|?/, "")
    .replace(/\|?\s*$/, "")
    .split("|")
    .map((c) => c.trim())
    .map((c): "left" | "right" | "center" | null => {
      const left = c.startsWith(":");
      const right = c.endsWith(":");
      if (left && right) return "center";
      if (right) return "right";
      if (left) return "left";
      return null;
    });
}
