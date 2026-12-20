/**
 * Minimal YAML frontmatter parser shared by Markdown-defined agents and
 * commands (`.dirgha/agents/*.md`, `.dirgha/commands/*.md`).
 *
 * Supports the subset those files need:
 *   - top-level `key: value` scalars (plain, single- or double-quoted)
 *   - inline lists: `key: [a, b]`
 *   - block lists:
 *       key:
 *         - a
 *         - b
 *   - one level of nested mappings:
 *       key:
 *         allow: [a]
 *         deny: [b]
 *
 * Anchors, multi-document streams and arbitrary nesting are rejected with a
 * clear error instead of being silently ignored.
 */

export interface MarkdownDocument {
  data: Record<string, unknown>;
  body: string;
}

export class FrontmatterError extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(line === undefined ? message : `line ${line}: ${message}`);
    this.name = "FrontmatterError";
  }
}

interface SourceLine {
  indent: number;
  text: string;
  number: number;
}

/**
 * Split a Markdown file into frontmatter data and body. Files without a
 * leading `---` return an empty data object and the whole text as body; the
 * caller decides whether frontmatter is mandatory.
 */
export function parseMarkdownDocument(text: string): MarkdownDocument {
  const normalized = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { data: {}, body: normalized.trim() };
  }
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      close = i;
      break;
    }
  }
  if (close < 0) {
    throw new FrontmatterError(
      "frontmatter opened with --- but was never closed",
      lines.length,
    );
  }
  const data = (() => {
    try {
      return parseYamlLite(lines.slice(1, close).join("\n"));
    } catch (error) {
      if (error instanceof FrontmatterError && error.line !== undefined) {
        // parseYamlLite numbers lines inside the block; the block starts on
        // document line 2, so shift to document coordinates.
        const reason = error.message.replace(/^line \d+: /, "");
        throw new FrontmatterError(reason, error.line + 1);
      }
      throw error;
    }
  })();
  const body = lines
    .slice(close + 1)
    .join("\n")
    .trim();
  return { data, body };
}

/** Parse the YAML-lite subset used by frontmatter into a plain object. */
export function parseYamlLite(raw: string): Record<string, unknown> {
  const lines = tokenize(raw);
  if (lines.length === 0) return {};
  if (lines[0]!.text.startsWith("- ")) {
    throw new FrontmatterError(
      "a top-level list is not supported; frontmatter must be key: value pairs",
      lines[0]!.number,
    );
  }
  const [value, next] = parseMapping(lines, 0, lines[0]!.indent);
  if (next < lines.length) {
    throw new FrontmatterError(
      `unexpected content ${JSON.stringify(lines[next]!.text)}`,
      lines[next]!.number,
    );
  }
  return value;
}

function tokenize(raw: string): SourceLine[] {
  const out: SourceLine[] = [];
  raw.split("\n").forEach((text, index) => {
    const trimmedEnd = text.trimEnd();
    if (trimmedEnd.trim().length === 0) return;
    if (trimmedEnd.trimStart().startsWith("#")) return;
    const leading = trimmedEnd.slice(0, trimmedEnd.length - trimmedEnd.trimStart().length);
    if (leading.includes("\t")) {
      throw new FrontmatterError(
        "tabs are not allowed for indentation; use spaces",
        index + 1,
      );
    }
    out.push({ indent: leading.length, text: trimmedEnd.trim(), number: index + 1 });
  });
  return out;
}

function parseMapping(
  lines: SourceLine[],
  start: number,
  indent: number,
): [Record<string, unknown>, number] {
  const out: Record<string, unknown> = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.indent < indent) break;
    if (line.indent > indent) {
      throw new FrontmatterError("unexpected indentation", line.number);
    }
    if (line.text.startsWith("- ")) break;
    const colon = line.text.indexOf(":");
    if (colon < 0) {
      throw new FrontmatterError(
        `expected "key: value", got ${JSON.stringify(line.text)}`,
        line.number,
      );
    }
    const key = line.text.slice(0, colon).trim();
    if (key.length === 0) {
      throw new FrontmatterError("empty key before ':'", line.number);
    }
    if (key in out) {
      throw new FrontmatterError(`duplicate key ${JSON.stringify(key)}`, line.number);
    }
    const rest = line.text.slice(colon + 1).trim();
    i++;
    if (rest === "|" || rest === ">") {
      throw new FrontmatterError(
        "block scalars (| or >) are not supported; keep the value on one line or use quotes",
        line.number,
      );
    }
    if (rest.length > 0) {
      out[key] = parseScalar(rest, line.number);
      continue;
    }
    const child = lines[i];
    if (child && child.indent > indent) {
      if (child.text.startsWith("- ")) {
        const [list, next] = parseSequence(lines, i, child.indent);
        out[key] = list;
        i = next;
      } else {
        const [map, next] = parseMapping(lines, i, child.indent);
        out[key] = map;
        i = next;
      }
    } else {
      out[key] = "";
    }
  }
  return [out, i];
}

function parseSequence(lines: SourceLine[], start: number, indent: number): [unknown[], number] {
  const out: unknown[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.indent !== indent || !line.text.startsWith("- ")) break;
    const item = line.text.slice(2).trim();
    if (item.length === 0) {
      throw new FrontmatterError("empty list item", line.number);
    }
    out.push(parseScalar(item, line.number));
    i++;
  }
  if (i < lines.length && lines[i]!.indent > indent) {
    throw new FrontmatterError(
      "nested list items are not supported; keep list entries on one line",
      lines[i]!.number,
    );
  }
  return [out, i];
}

function parseScalar(raw: string, line: number): unknown {
  if (raw.startsWith("[")) {
    if (!raw.endsWith("]")) {
      throw new FrontmatterError("inline list is missing its closing ']'", line);
    }
    const inner = raw.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitInline(inner, line).map((part) => parseScalar(part, line));
  }
  if (raw.startsWith('"')) {
    if (!raw.endsWith('"') || raw.length < 2) {
      throw new FrontmatterError("unterminated double-quoted string", line);
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new FrontmatterError("invalid double-quoted string", line);
    }
  }
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) {
      throw new FrontmatterError("unterminated single-quoted string", line);
    }
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null" || raw === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

function splitInline(raw: string, line: number): string[] {
  const parts: string[] = [];
  let buffer = "";
  let quote: string | null = null;
  for (const ch of raw) {
    if (quote) {
      buffer += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buffer += ch;
      continue;
    }
    if (ch === ",") {
      if (buffer.trim().length > 0) parts.push(buffer.trim());
      buffer = "";
      continue;
    }
    buffer += ch;
  }
  if (quote) {
    throw new FrontmatterError("unterminated quote inside inline list", line);
  }
  if (buffer.trim().length > 0) parts.push(buffer.trim());
  return parts;
}

/** Trimmed non-empty string, or undefined for anything else. */
export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** String list, or undefined when the value is not a list. */
export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" && typeof item !== "number") return undefined;
    const text = String(item).trim();
    if (text.length > 0) out.push(text);
  }
  return out;
}
