/**
 * Paste pipeline: bracketed-paste stream parsing, paste-burst detection
 * for terminals without bracketed paste, and compact placeholders for
 * large pastes.
 *
 * All three pieces are pure (no stdin/stdout) so they can be unit tested
 * deterministically, including split escape sequences and 100 KB inputs.
 */

import { DEFAULT_PASTE_THRESHOLD_BYTES } from "./input-config.js";

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";
export const BRACKETED_PASTE_ENABLE = "\x1b[?2004h";
export const BRACKETED_PASTE_DISABLE = "\x1b[?2004l";

export interface PasteStreamEvent {
  type: "text" | "paste";
  text: string;
}

function longestMarkerSuffix(data: string, marker: string): number {
  const max = Math.min(marker.length - 1, data.length);
  for (let k = max; k > 0; k -= 1) {
    if (data.endsWith(marker.slice(0, k))) return k;
  }
  return 0;
}

/**
 * Incremental bracketed-paste parser. Handles start/end markers split
 * across arbitrary chunk boundaries (including single-byte splits) and
 * multiple pastes in one stream.
 */
export class BracketedPasteExtractor {
  private state: "text" | "paste" = "text";
  private pending = "";
  private pasteBuf = "";

  get inPaste(): boolean {
    return this.state === "paste";
  }

  feed(chunk: string): PasteStreamEvent[] {
    const events: PasteStreamEvent[] = [];
    let data = chunk;
    let guard = 0;
    while (data.length > 0 && guard < 10_000) {
      guard += 1;
      if (this.state === "text") {
        const combined = this.pending + data;
        this.pending = "";
        data = "";
        const startIdx = combined.indexOf(BRACKETED_PASTE_START);
        if (startIdx !== -1) {
          if (startIdx > 0) {
            events.push({ type: "text", text: combined.slice(0, startIdx) });
          }
          data = combined.slice(startIdx + BRACKETED_PASTE_START.length);
          this.state = "paste";
          this.pasteBuf = "";
          continue;
        }
        const hold = longestMarkerSuffix(combined, BRACKETED_PASTE_START);
        const emit = combined.slice(0, combined.length - hold);
        if (emit.length > 0) events.push({ type: "text", text: emit });
        this.pending = combined.slice(combined.length - hold);
      } else {
        const combined = this.pasteBuf + data;
        data = "";
        const endIdx = combined.indexOf(BRACKETED_PASTE_END);
        if (endIdx !== -1) {
          events.push({ type: "paste", text: combined.slice(0, endIdx) });
          data = combined.slice(endIdx + BRACKETED_PASTE_END.length);
          this.pasteBuf = "";
          this.state = "text";
          continue;
        }
        this.pasteBuf = combined;
      }
    }
    return events;
  }

  /** Flush any held partial marker or unclosed paste at end of input. */
  flush(): PasteStreamEvent[] {
    const events: PasteStreamEvent[] = [];
    if (this.state === "paste") {
      if (this.pasteBuf.length > 0) {
        events.push({ type: "paste", text: this.pasteBuf });
      }
    } else if (this.pending.length > 0) {
      events.push({ type: "text", text: this.pending });
    }
    this.pending = "";
    this.pasteBuf = "";
    this.state = "text";
    return events;
  }
}

/** Parse a full stream (one string or many chunks) into text + pastes. */
export function parseBracketedPasteStream(
  chunks: string | readonly string[],
): { text: string; pastes: string[]; events: PasteStreamEvent[] } {
  const extractor = new BracketedPasteExtractor();
  const events: PasteStreamEvent[] = [];
  const list = typeof chunks === "string" ? [chunks] : chunks;
  for (const chunk of list) {
    events.push(...extractor.feed(chunk));
  }
  events.push(...extractor.flush());
  const text = events
    .filter((e) => e.type === "text")
    .map((e) => e.text)
    .join("");
  const pastes = events.filter((e) => e.type === "paste").map((e) => e.text);
  return { text, pastes, events };
}

/** Remove literal bracketed-paste markers from an already-read string. */
export function stripBracketedPasteMarkers(text: string): string {
  return text.split(BRACKETED_PASTE_START).join("").split(BRACKETED_PASTE_END).join("");
}

function countLines(s: string): number {
  if (s === "") return 0;
  let n = 1;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === "\n") n += 1;
  }
  return n;
}

function insertionDelta(
  prev: string,
  next: string,
): { start: number; end: number; inserted: string } | null {
  if (next.length <= prev.length) return null;
  let prefix = 0;
  while (
    prefix < prev.length &&
    prefix < next.length &&
    prev[prefix] === next[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < prev.length - prefix &&
    suffix < next.length - prefix &&
    prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const start = prefix;
  const end = next.length - suffix;
  if (end <= start) return null;
  return { start, end, inserted: next.slice(start, end) };
}

export interface PasteBurstOptions {
  /** Minimum inserted characters in a tick to count as a paste. */
  charThreshold?: number;
  /** Minimum newline delta in a tick to count as a paste. */
  lineThreshold?: number;
  /** Chunks arriving within this window merge into one burst. */
  burstWindowMs?: number;
  /** Bursts strictly larger than this (UTF-8 bytes) collapse. */
  placeholderThresholdBytes?: number;
}

export interface PasteBurst {
  start: number;
  end: number;
  chars: number;
  bytes: number;
  lines: number;
  chunks: number;
  collapsed: boolean;
  text: string;
}

interface ActiveBurst {
  start: number;
  end: number;
  chars: number;
  bytes: number;
  lines: number;
  chunks: number;
  lastAt: number;
}

/**
 * Detects pastes from consecutive buffer snapshots (for terminals that do
 * not send bracketed-paste markers) and merges multi-tick bursts that land
 * within `burstWindowMs`.
 */
export class PasteBurstDetector {
  private readonly charThreshold: number;
  private readonly lineThreshold: number;
  private readonly burstWindowMs: number;
  private readonly placeholderThresholdBytes: number;
  private active: ActiveBurst | null = null;

  constructor(opts: PasteBurstOptions = {}) {
    this.charThreshold = opts.charThreshold ?? 50;
    this.lineThreshold = opts.lineThreshold ?? 2;
    this.burstWindowMs = opts.burstWindowMs ?? 100;
    this.placeholderThresholdBytes =
      opts.placeholderThresholdBytes ?? DEFAULT_PASTE_THRESHOLD_BYTES;
  }

  reset(): void {
    this.active = null;
  }

  observe(prev: string, next: string, now: number = Date.now()): PasteBurst | null {
    if (next.length < prev.length) {
      this.active = null;
      return null;
    }
    const delta = insertionDelta(prev, next);
    if (!delta) {
      return null;
    }
    const insertedLines = countLines(delta.inserted);
    const newlineDelta = countLines(next) - countLines(prev);
    const isPasteLike =
      delta.inserted.length >= this.charThreshold ||
      newlineDelta >= this.lineThreshold;
    const insertedBytes = Buffer.byteLength(delta.inserted, "utf8");

    if (
      this.active &&
      now - this.active.lastAt <= this.burstWindowMs &&
      delta.start === this.active.end
    ) {
      const merged: ActiveBurst = {
        ...this.active,
        end: delta.end,
        chars: this.active.chars + delta.inserted.length,
        bytes: this.active.bytes + insertedBytes,
        lines: countLines(next.slice(this.active.start, delta.end)),
        chunks: this.active.chunks + 1,
        lastAt: now,
      };
      this.active = merged;
      return this.snapshot(merged, next);
    }

    if (isPasteLike) {
      const fresh: ActiveBurst = {
        start: delta.start,
        end: delta.end,
        chars: delta.inserted.length,
        bytes: insertedBytes,
        lines: insertedLines,
        chunks: 1,
        lastAt: now,
      };
      this.active = fresh;
      return this.snapshot(fresh, next);
    }

    this.active = null;
    return null;
  }

  private snapshot(active: ActiveBurst, value: string): PasteBurst {
    return {
      start: active.start,
      end: active.end,
      chars: active.chars,
      bytes: active.bytes,
      lines: active.lines,
      chunks: active.chunks,
      collapsed: active.bytes > this.placeholderThresholdBytes,
      text: value.slice(active.start, active.end),
    };
  }
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function shouldCollapsePaste(
  text: string,
  thresholdBytes: number = DEFAULT_PASTE_THRESHOLD_BYTES,
): boolean {
  return Buffer.byteLength(text, "utf8") > thresholdBytes;
}

export interface PastePlaceholder {
  id: number;
  token: string;
  bytes: number;
  lines: number;
  chars: number;
  preview: string;
}

export function createPastePlaceholder(
  text: string,
  id: number,
): PastePlaceholder {
  const bytes = Buffer.byteLength(text, "utf8");
  const lines = countLines(text);
  const firstLine = (text.split("\n")[0] ?? "").trim();
  const preview =
    firstLine.length > 40 ? `${firstLine.slice(0, 39)}…` : firstLine;
  const lineLabel = lines === 1 ? "1 line" : `${lines} lines`;
  return {
    id,
    token: `[Pasted #${id} · ${formatByteSize(bytes)} · ${lineLabel}]`,
    bytes,
    lines,
    chars: text.length,
    preview,
  };
}

/**
 * In-memory store backing compact placeholders. The placeholder token is
 * what appears in the visible prompt; the full text is recovered with
 * `expand(id)`.
 */
export class PastePlaceholderStore {
  private nextId = 1;
  private readonly entriesById = new Map<
    number,
    { placeholder: PastePlaceholder; text: string }
  >();

  add(text: string, opts: { id?: number } = {}): PastePlaceholder {
    const id = opts.id ?? this.nextId;
    if (id >= this.nextId) this.nextId = id + 1;
    const placeholder = createPastePlaceholder(text, id);
    this.entriesById.set(id, { placeholder, text });
    return placeholder;
  }

  get(id: number): PastePlaceholder | undefined {
    return this.entriesById.get(id)?.placeholder;
  }

  expand(id: number): string | undefined {
    return this.entriesById.get(id)?.text;
  }

  collapse(id: number): PastePlaceholder | undefined {
    return this.entriesById.get(id)?.placeholder;
  }

  remove(id: number): boolean {
    return this.entriesById.delete(id);
  }

  get size(): number {
    return this.entriesById.size;
  }

  list(): PastePlaceholder[] {
    return [...this.entriesById.values()].map((e) => e.placeholder);
  }
}

/** Replace any placeholder tokens present in `text` with their full text. */
export function expandPlaceholders(
  text: string,
  store: PastePlaceholderStore,
): string {
  let out = text;
  for (const placeholder of store.list()) {
    if (out.includes(placeholder.token)) {
      const full = store.expand(placeholder.id);
      if (full !== undefined) {
        out = out.split(placeholder.token).join(full);
      }
    }
  }
  return out;
}
