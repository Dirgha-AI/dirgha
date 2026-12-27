/**
 * Pinned verbatim task anchors for compaction.
 *
 * The progress ledger keeps a structured goal, but long tasks also need the
 * user's exact original wording. The first user instruction on the current
 * path is pinned verbatim (up to 8000 characters) and carried across
 * compaction generations by parsing the `<pinned-user-instructions>` block
 * out of the previous summary. Up to four anchors are kept.
 *
 * Anchors are persisted unconditionally: a compliant model may already quote
 * the task statement, and skipping the block when it does would break the
 * next generation's parse. Each anchor is length-delimited
 * (`<instruction chars="N">` followed by exactly N characters and a closing
 * tag), so an instruction containing reserved markup such as `<instruction>`
 * or `</pinned-user-instructions>` round-trips verbatim instead of being
 * dropped or truncating the block.
 */

import type { Message } from "../kernel/types.js";

/** Anchors larger than this are not inlined verbatim (pasted logs etc.). */
export const PINNED_ANCHOR_MAX_CHARS = 8000;

/** Total anchor cap across compaction generations (persisted + new). */
export const PINNED_ANCHOR_MAX_TOTAL = 4;

const PINNED_BLOCK_OPEN = "<pinned-user-instructions>";
const PINNED_BLOCK_CLOSE = "</pinned-user-instructions>";
const INSTRUCTION_OPEN_PREFIX = '<instruction chars="';
const INSTRUCTION_CLOSE = "\n</instruction>";

function messageText(msg: Message): string {
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");
}

/** Extract the genesis user message (the task statement) for verbatim pinning. */
export function extractPinnedUserMessages(
  messages: Message[],
  options: { pinGenesis?: boolean } = {},
): string[] {
  if (options.pinGenesis === false) return [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = messageText(message).trim();
    if (text) return [text];
  }
  return [];
}

/**
 * Parse anchors written by the earlier unversioned format
 * (`<instruction>...</instruction>`). Used only as a fallback when a summary
 * carries no length-delimited entries, so anchors persisted before the format
 * upgrade survive the next compaction; new summaries are always written
 * length-delimited.
 */
function parseLegacyPinnedAnchors(previousSummary: string): string[] {
  const openIndex = previousSummary.indexOf(PINNED_BLOCK_OPEN);
  if (openIndex < 0) return [];
  const closeIndex = previousSummary.indexOf(
    PINNED_BLOCK_CLOSE,
    openIndex + PINNED_BLOCK_OPEN.length,
  );
  if (closeIndex < 0) return [];
  const block = previousSummary.slice(
    openIndex + PINNED_BLOCK_OPEN.length,
    closeIndex,
  );
  const anchors: string[] = [];
  for (const match of block.matchAll(/<instruction>([\s\S]*?)<\/instruction>/g)) {
    const text = (match[1] ?? "").trim();
    if (text.length > 0 && text.length <= PINNED_ANCHOR_MAX_CHARS) {
      anchors.push(text);
    }
  }
  return anchors;
}

/**
 * Parse anchors persisted by a previous compaction. Each entry is read by its
 * declared character count, so reserved markup inside the anchor text is
 * returned verbatim and never terminates the block early. Summaries written
 * before the length-delimited format fall back to the unversioned
 * `<instruction>...</instruction>` parser.
 */
export function parsePinnedAnchors(previousSummary: string | undefined): string[] {
  if (!previousSummary) return [];
  const openIndex = previousSummary.indexOf(PINNED_BLOCK_OPEN);
  if (openIndex < 0) return [];
  const anchors: string[] = [];
  let cursor = openIndex + PINNED_BLOCK_OPEN.length;
  for (;;) {
    const next = previousSummary.indexOf(INSTRUCTION_OPEN_PREFIX, cursor);
    if (next < 0) break;
    const closeBefore = previousSummary.indexOf(PINNED_BLOCK_CLOSE, cursor);
    if (closeBefore >= 0 && closeBefore < next) break;
    const headerEnd = previousSummary.indexOf(">\n", next);
    if (headerEnd < 0) break;
    const header = previousSummary.slice(next, headerEnd + 1);
    const match = /^<instruction chars="(\d+)">$/.exec(header);
    if (!match) break;
    const length = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isFinite(length) || length < 0) break;
    const textStart = headerEnd + 2;
    const textEnd = textStart + length;
    if (textEnd > previousSummary.length) break;
    if (!previousSummary.startsWith(INSTRUCTION_CLOSE, textEnd)) break;
    const text = previousSummary.slice(textStart, textEnd);
    if (text.length > 0 && text.length <= PINNED_ANCHOR_MAX_CHARS) {
      anchors.push(text);
    }
    cursor = textEnd + INSTRUCTION_CLOSE.length;
  }
  if (anchors.length > 0) return anchors;
  return parseLegacyPinnedAnchors(previousSummary);
}

/**
 * Format pinned anchors as a verbatim block prefixed to the compacted summary.
 * Each anchor is length-delimited so any text (including reserved markup)
 * round-trips exactly through {@link parsePinnedAnchors}.
 */
export function formatPinnedAnchors(anchors: string[]): string {
  const blocks = anchors.filter(
    (text) => text.length > 0 && text.length <= PINNED_ANCHOR_MAX_CHARS,
  );
  if (blocks.length === 0) return "";
  const body = blocks
    .map((text) => `<instruction chars="${text.length}">\n${text}\n</instruction>`)
    .join("\n");
  return (
    `${PINNED_BLOCK_OPEN}\n` +
    "[Pinned verbatim — the user's original instructions; quote exactly, never rephrase, never drop]\n" +
    `${body}\n` +
    `${PINNED_BLOCK_CLOSE}\n\n`
  );
}

/**
 * Prepend pinned anchors to a freshly generated compaction summary. On the
 * first compaction the genesis user message is pinned; on later compactions
 * the persisted anchors are carried forward and no new anchors are added
 * (mid-session user messages are covered by the All User Messages section).
 */
export function applyPinnedAnchorsToSummary(
  summary: string,
  messages: Message[],
  previousSummary: string | undefined,
): { summary: string; anchors: string[] } {
  const isGenesis = !previousSummary;
  const persistedAnchors = parsePinnedAnchors(previousSummary);
  const rangeAnchors = extractPinnedUserMessages(messages, { pinGenesis: isGenesis });
  const mergedAnchors = [...persistedAnchors];
  for (const anchor of rangeAnchors) {
    if (!mergedAnchors.includes(anchor)) mergedAnchors.push(anchor);
  }
  const anchors = mergedAnchors.slice(0, PINNED_ANCHOR_MAX_TOTAL);
  const pinnedBlock = formatPinnedAnchors(anchors);
  return { summary: pinnedBlock ? pinnedBlock + summary : summary, anchors };
}

const SUMMARY_OPEN = "[Compacted summary of earlier turns]";
const SUMMARY_CLOSE = "[Anchored progress ledger]";

/**
 * Find the previous compaction summary embedded in the history (the synthetic
 * user message produced by an earlier compaction). Returns undefined when the
 * history has not been compacted yet.
 */
export function findPreviousCompactionSummary(messages: Message[]): string | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = messageText(message);
    if (!text.startsWith(SUMMARY_OPEN)) continue;
    const start = text.indexOf(SUMMARY_OPEN) + SUMMARY_OPEN.length;
    const end = text.indexOf(SUMMARY_CLOSE, start);
    const body = (end === -1 ? text.slice(start) : text.slice(start, end)).trim();
    if (body) return body;
  }
  return undefined;
}
