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
 * next generation's parse. Texts containing the block markup itself are
 * excluded so the format stays parseable.
 */

import type { Message } from "../kernel/types.js";

/** Anchors larger than this are not inlined verbatim (pasted logs etc.). */
export const PINNED_ANCHOR_MAX_CHARS = 8000;

/** Total anchor cap across compaction generations (persisted + new). */
export const PINNED_ANCHOR_MAX_TOTAL = 4;

const PINNED_BLOCK_OPEN = "<pinned-user-instructions>";
const PINNED_BLOCK_CLOSE = "</pinned-user-instructions>";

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

/** Parse anchors persisted by a previous compaction. */
export function parsePinnedAnchors(previousSummary: string | undefined): string[] {
  if (!previousSummary) return [];
  const match = previousSummary.match(
    new RegExp(`${PINNED_BLOCK_OPEN}([\\s\\S]*?)${PINNED_BLOCK_CLOSE}`),
  );
  if (!match) return [];
  return [...(match[1] ?? "").matchAll(/<instruction>([\s\S]*?)<\/instruction>/g)]
    .map((m) => (m[1] ?? "").trim())
    .filter((text) => text.length > 0 && text.length <= PINNED_ANCHOR_MAX_CHARS);
}

/** Format pinned anchors as a verbatim block prefixed to the compacted summary. */
export function formatPinnedAnchors(anchors: string[]): string {
  const blocks = anchors.filter(
    (text) =>
      text.length > 0 &&
      text.length <= PINNED_ANCHOR_MAX_CHARS &&
      !text.includes("<instruction>") &&
      !text.includes(PINNED_BLOCK_CLOSE),
  );
  if (blocks.length === 0) return "";
  const body = blocks.map((text) => `<instruction>\n${text}\n</instruction>`).join("\n");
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
