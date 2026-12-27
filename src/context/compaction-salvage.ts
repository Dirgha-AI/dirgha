/**
 * Salvage a summary truncated by the output token cap.
 *
 * A summariser that stops on the token cap used to be rejected outright,
 * which can deadlock a session at the context wall. A truncated summary that
 * still carries enough usable text is accepted after dropping its trailing
 * partial section, with a truncation note. A tool call inside a summary is
 * still rejected: a summary is text, never an action.
 *
 * The summariser prompt asks for a `<state_snapshot>` XML document, so the
 * primary salvage path bounds the output to the last complete section element
 * and closes the root element; a partial final element is never kept. A
 * Markdown-formatted response (a model that ignored the XML prompt) falls
 * back to dropping its trailing `## ` section.
 */

/** Minimum usable length for a summary salvaged from a length stop. */
export const MIN_SALVAGEABLE_SUMMARY_CHARS = 500;

const SNAPSHOT_OPEN = "<state_snapshot>";
const SNAPSHOT_CLOSE = "</state_snapshot>";

/** Section elements the summariser prompt asks for, in document order. */
const XML_SECTION_TAGS = [
  "overall_goal",
  "active_constraints",
  "all_user_messages",
  "files_and_code_sections",
  "key_knowledge",
  "artifact_trail",
  "file_system_state",
  "recent_actions",
  "task_state",
  "next_steps",
] as const;

function looksLikeXmlSnapshot(text: string): boolean {
  return (
    text.includes(SNAPSHOT_OPEN) ||
    text.includes("<scratchpad>") ||
    XML_SECTION_TAGS.some((tag) => text.includes(`<${tag}>`))
  );
}

/**
 * Bound a truncated `<state_snapshot>` response to its last complete section
 * element and close the root. Returns undefined when no section completed
 * (e.g. the truncation happened inside the first section or inside the
 * scratchpad), so the caller falls back instead of keeping a partial element.
 */
function salvageXmlSnapshot(text: string): string | undefined {
  const rootOpen = text.indexOf(SNAPSHOT_OPEN);
  let start = rootOpen;
  if (start < 0) {
    for (const tag of XML_SECTION_TAGS) {
      const idx = text.indexOf(`<${tag}>`);
      if (idx >= 0 && (start < 0 || idx < start)) start = idx;
    }
  }
  if (start < 0) return undefined;

  const rootClose = text.indexOf(SNAPSHOT_CLOSE, start);
  if (rootClose >= 0) {
    return text.slice(start, rootClose + SNAPSHOT_CLOSE.length).trimEnd();
  }

  let lastCompleteEnd = -1;
  for (const tag of XML_SECTION_TAGS) {
    const close = `</${tag}>`;
    const idx = text.lastIndexOf(close);
    if (idx >= 0 && idx + close.length > lastCompleteEnd) {
      lastCompleteEnd = idx + close.length;
    }
  }
  if (lastCompleteEnd <= start) return undefined;

  const body = text.slice(start, lastCompleteEnd).trimEnd();
  return rootOpen >= 0
    ? `${body}\n${SNAPSHOT_CLOSE}`
    : `${SNAPSHOT_OPEN}\n${body}\n${SNAPSHOT_CLOSE}`;
}

function salvageMarkdownSummary(text: string): string | undefined {
  const lastSectionStart = text.lastIndexOf("\n## ");
  const body = (lastSectionStart > 0 ? text.slice(0, lastSectionStart) : text).trimEnd();
  return body.length > 0 ? body : undefined;
}

/**
 * Drop the trailing partial section of a summary cut off by a length stop.
 * Returns undefined when too little survives to be worth keeping.
 */
export function salvageTruncatedSummary(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const body = looksLikeXmlSnapshot(trimmed)
    ? salvageXmlSnapshot(trimmed)
    : salvageMarkdownSummary(trimmed);
  if (body === undefined || body.length < MIN_SALVAGEABLE_SUMMARY_CHARS) {
    return undefined;
  }
  return `${body}\n\n[summary truncated: generation hit the token cap]`;
}

export interface SummarizationResponse {
  text: string;
  /** Canonical stop reason of the summariser turn, when known. */
  stopReason?: string;
  /** True when the summariser emitted a tool call. */
  hasToolCalls?: boolean;
}

export interface SummarizationResolution {
  failure?: string;
  text?: string;
  salvaged?: boolean;
}

/**
 * Decide what to do with one summariser response:
 *   - tool call → failure;
 *   - length stop with enough usable text → salvaged text;
 *   - length stop with a fragment → failure;
 *   - error/aborted → undefined (caller keeps its existing fallback);
 *   - normal → undefined (caller uses the text as-is).
 */
export function resolveSummarization(
  response: SummarizationResponse,
  label: string,
): SummarizationResolution | undefined {
  if (response.stopReason === "error" || response.stopReason === "aborted") return undefined;
  if (response.hasToolCalls) {
    return { failure: `${label} attempted to call a tool` };
  }
  if (response.stopReason === "max_tokens" || response.stopReason === "length") {
    const salvaged = salvageTruncatedSummary(response.text);
    if (salvaged === undefined) {
      return {
        failure: `${label} failed: generation hit the token cap before producing a usable summary`,
      };
    }
    return { text: salvaged, salvaged: true };
  }
  return undefined;
}
