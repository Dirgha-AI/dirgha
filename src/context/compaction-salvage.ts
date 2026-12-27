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
 * primary salvage path tokenises the XML (skipping comments, CDATA,
 * processing instructions and declarations), bounds the output to the last
 * complete section element and closes the root element; a partial final
 * element is never kept. A Markdown-formatted response (a model that ignored
 * the XML prompt) falls back to dropping its trailing `## ` section.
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

const SECTION_TAGS = new Set<string>(XML_SECTION_TAGS);

const XML_TAG_RE = /^<\s*(\/?)\s*([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/;

interface XmlTagToken {
  kind: "open" | "close" | "self";
  name: string;
  start: number;
  end: number;
}

/**
 * Tokenise XML start/end/self-closing tags while skipping comments, CDATA
 * sections, processing instructions and declarations, so markup-looking text
 * inside them never moves a salvage boundary.
 */
function xmlTagTokens(text: string): XmlTagToken[] {
  const tokens: XmlTagToken[] = [];
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (text.startsWith("<!", lt)) {
      const end = text.indexOf(">", lt + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    const match = XML_TAG_RE.exec(text.slice(lt));
    if (!match) {
      i = lt + 1;
      continue;
    }
    const raw = match[0];
    const closing = match[1] === "/";
    const selfClosing = match[4] === "/";
    tokens.push({
      kind: closing ? "close" : selfClosing ? "self" : "open",
      name: match[2] ?? "",
      start: lt,
      end: lt + raw.length,
    });
    i = lt + raw.length;
  }
  return tokens;
}

function looksLikeXmlSnapshot(text: string): boolean {
  for (const token of xmlTagTokens(text)) {
    if (token.name === "state_snapshot" || token.name === "scratchpad") return true;
    if (SECTION_TAGS.has(token.name)) return true;
  }
  return false;
}

/**
 * Bound a truncated `<state_snapshot>` response to its last complete section
 * element and close the root. Returns undefined when no section completed
 * (e.g. the truncation happened inside the first section or inside the
 * scratchpad), so the caller falls back instead of keeping a partial element.
 * Comments, CDATA and declarations are skipped by the tokenizer, so
 * markup-looking text inside them cannot move the boundary.
 */
function salvageXmlSnapshot(text: string): string | undefined {
  const tokens = xmlTagTokens(text);
  let rootOpen: XmlTagToken | undefined;
  let rootClose: XmlTagToken | undefined;
  let firstSectionOpen: XmlTagToken | undefined;
  const openSections: string[] = [];
  let lastCompleteEnd = -1;

  for (const token of tokens) {
    if (token.name === "state_snapshot") {
      if (token.kind === "open" && !rootOpen) {
        rootOpen = token;
      } else if (token.kind === "close" && rootOpen && !rootClose) {
        rootClose = token;
        break;
      }
      continue;
    }
    if (!SECTION_TAGS.has(token.name)) continue;
    if (token.kind === "self") {
      if (!firstSectionOpen) firstSectionOpen = token;
      lastCompleteEnd = token.end;
    } else if (token.kind === "open") {
      if (!firstSectionOpen) firstSectionOpen = token;
      openSections.push(token.name);
    } else {
      const idx = openSections.lastIndexOf(token.name);
      if (idx >= 0) {
        openSections.splice(idx);
        lastCompleteEnd = token.end;
      }
    }
  }

  if (rootClose) {
    if (rootOpen) return text.slice(rootOpen.start, rootClose.end).trimEnd();
    if (!firstSectionOpen) return undefined;
    const body = text.slice(firstSectionOpen.start, rootClose.start).trimEnd();
    return `${SNAPSHOT_OPEN}\n${body}\n${SNAPSHOT_CLOSE}`;
  }

  const start = rootOpen?.start ?? firstSectionOpen?.start;
  if (start === undefined) return undefined;
  if (lastCompleteEnd <= start) return undefined;
  const body = text.slice(start, lastCompleteEnd).trimEnd();
  return rootOpen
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
