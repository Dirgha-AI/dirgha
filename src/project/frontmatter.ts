/**
 * Markdown frontmatter parser for project-local knowledge artifacts.
 *
 * Supports the small YAML-lite subset used by `.dirgha/knowledge/*.md`
 * and `.dirgha/rules/*.md`: top-level scalar strings, inline arrays
 * (`key: [a, b]`), and block lists (`key:\n  - a`). No nested maps,
 * anchors, or block scalars — keeping the dialect tiny means the same
 * parser works identically in the CLI and in tests.
 */

export type FrontmatterValue = string | string[];

export interface ParsedFrontmatter {
  ok: true;
  data: Record<string, FrontmatterValue>;
  body: string;
}

export interface FrontmatterError {
  ok: false;
  error: string;
}

export type FrontmatterResult = ParsedFrontmatter | FrontmatterError;

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      const item = current.trim();
      if (item) items.push(item);
      current = "";
      continue;
    }
    current += ch;
  }
  const last = current.trim();
  if (last) items.push(last);
  return items;
}

function parseScalar(raw: string): FrontmatterValue {
  const value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) {
    return parseInlineArray(value);
  }
  return stripQuotes(value);
}

/**
 * Parse leading `---` frontmatter and return the body below it. A file
 * without frontmatter is an explicit error so validation never silently
 * accepts a card/rule with missing required fields.
 */
export function parseFrontmatter(text: string): FrontmatterResult {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { ok: false, error: "missing frontmatter block" };
  }
  const end = normalized.indexOf("\n---\n", 4);
  const endAtEof = normalized.endsWith("\n---")
    ? normalized.length - 4
    : -1;
  const closeIndex = end >= 0 ? end : endAtEof;
  if (closeIndex < 0) {
    return { ok: false, error: "unterminated frontmatter block" };
  }
  const rawBlock = normalized.slice(4, closeIndex);
  const bodyStart =
    end >= 0 ? end + "\n---\n".length : normalized.length;
  const body = normalized.slice(bodyStart);
  const data: Record<string, FrontmatterValue> = {};
  const lines = rawBlock.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^[\t ]/.test(line)) {
      return {
        ok: false,
        error: `unexpected indented line in frontmatter: ${line.trim()}`,
      };
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return { ok: false, error: `invalid frontmatter line: ${line.trim()}` };
    }
    const key = line.slice(0, colon).trim();
    const rest = line.slice(colon + 1).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      return { ok: false, error: `invalid frontmatter key: ${key}` };
    }
    if (rest.length > 0) {
      data[key] = parseScalar(rest);
      continue;
    }

    // Empty value: accept a following block list, otherwise an empty string.
    const items: string[] = [];
    let j = i + 1;
    let sawItem = false;
    while (j < lines.length) {
      const child = lines[j];
      if (!child.trim() || child.trim().startsWith("#")) {
        j++;
        continue;
      }
      if (!/^[\t ]+-\s*/.test(child)) break;
      sawItem = true;
      items.push(stripQuotes(child.replace(/^[\t ]+-\s*/, "")));
      j++;
    }
    if (sawItem) {
      data[key] = items;
      i = j - 1;
    } else {
      data[key] = "";
    }
  }

  return { ok: true, data, body };
}

/** Read a frontmatter field as a string; undefined when absent or an array. */
export function getString(
  data: Record<string, FrontmatterValue>,
  key: string,
): string | undefined {
  const value = data[key];
  if (typeof value === "string") return value;
  return undefined;
}

/**
 * Read a frontmatter field as a string list. A single scalar becomes a
 * one-element list; an absent field returns undefined so callers can
 * distinguish "missing" from "explicitly empty".
 */
export function getStringList(
  data: Record<string, FrontmatterValue>,
  key: string,
): string[] | undefined {
  const value = data[key];
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.map((v) => v.trim()).filter((v) => v.length > 0);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? [trimmed] : [];
}
