/**
 * Minimal TOML subset parser for reading peer configuration files
 * (Codex `config.toml`, `.codex/agents/*.toml`).
 *
 * Supported: comments, `[table]` headers with dotted/quoted keys, `key = value`
 * with basic/literal strings, multi-line `"""`/`'''` strings, arrays, inline
 * tables, booleans and numbers. Array-of-tables headers (`[[x]]`) are skipped
 * with their section so real-world files do not fail to parse. Anchors,
 * dates and other TOML features are returned as raw strings rather than
 * guessed at.
 */

export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

class TomlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TomlParseError";
  }
}

function splitKeyPath(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        current += raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ".") {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current.trim());
  return parts.filter((part) => part.length > 0);
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

class ValueReader {
  constructor(
    private readonly text: string,
    public pos: number,
  ) {}

  private peek(): string | undefined {
    return this.text[this.pos];
  }

  private skipWhitespaceAndComments(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]!;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        this.pos += 1;
        continue;
      }
      if (ch === "#") {
        while (this.pos < this.text.length && this.text[this.pos] !== "\n") this.pos += 1;
        continue;
      }
      break;
    }
  }

  private readBasicString(multiline: boolean): string {
    let out = "";
    if (multiline) {
      if (this.text.startsWith("\r\n", this.pos)) this.pos += 2;
      else if (this.text[this.pos] === "\n") this.pos += 1;
    }
    while (this.pos < this.text.length) {
      if (multiline && this.text.startsWith('"""', this.pos)) {
        this.pos += 3;
        return out;
      }
      const ch = this.text[this.pos]!;
      if (!multiline && ch === '"') {
        this.pos += 1;
        return out;
      }
      if (ch === "\\") {
        const next = this.text[this.pos + 1];
        this.pos += 2;
        if (next === "n") out += "\n";
        else if (next === "t") out += "\t";
        else if (next === "r") out += "\r";
        else if (next === '"') out += '"';
        else if (next === "\\") out += "\\";
        else if (next === "u") {
          const hex = this.text.slice(this.pos, this.pos + 4);
          this.pos += 4;
          out += String.fromCharCode(Number.parseInt(hex, 16) || 0);
        } else if (next === "\n") {
          while (this.pos < this.text.length && /[ \t\r\n]/.test(this.text[this.pos]!)) this.pos += 1;
        } else if (next !== undefined) out += next;
        continue;
      }
      out += ch;
      this.pos += 1;
    }
    throw new TomlParseError("unterminated string");
  }

  private readLiteralString(multiline: boolean): string {
    let out = "";
    if (multiline) {
      if (this.text.startsWith("\r\n", this.pos)) this.pos += 2;
      else if (this.text[this.pos] === "\n") this.pos += 1;
    }
    while (this.pos < this.text.length) {
      if (multiline && this.text.startsWith("'''", this.pos)) {
        this.pos += 3;
        return out;
      }
      const ch = this.text[this.pos]!;
      if (!multiline && ch === "'") {
        this.pos += 1;
        return out;
      }
      out += ch;
      this.pos += 1;
    }
    throw new TomlParseError("unterminated literal string");
  }

  private readBare(): string {
    const start = this.pos;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]!;
      if (ch === "\n" || ch === "," || ch === "]" || ch === "}" || ch === "#") break;
      this.pos += 1;
    }
    return this.text.slice(start, this.pos).trim();
  }

  readValue(): TomlValue {
    this.skipWhitespaceAndComments();
    const ch = this.peek();
    if (ch === undefined) throw new TomlParseError("unexpected end of input");
    if (this.text.startsWith('"""', this.pos)) {
      this.pos += 3;
      return this.readBasicString(true);
    }
    if (this.text.startsWith("'''", this.pos)) {
      this.pos += 3;
      return this.readLiteralString(true);
    }
    if (ch === '"') {
      this.pos += 1;
      return this.readBasicString(false);
    }
    if (ch === "'") {
      this.pos += 1;
      return this.readLiteralString(false);
    }
    if (ch === "[") {
      this.pos += 1;
      const items: TomlValue[] = [];
      for (;;) {
        this.skipWhitespaceAndComments();
        if (this.peek() === "]") {
          this.pos += 1;
          return items;
        }
        items.push(this.readValue());
        this.skipWhitespaceAndComments();
        if (this.peek() === ",") {
          this.pos += 1;
          continue;
        }
        if (this.peek() === "]") {
          this.pos += 1;
          return items;
        }
        throw new TomlParseError("expected ',' or ']' in array");
      }
    }
    if (ch === "{") {
      this.pos += 1;
      const table: TomlTable = {};
      for (;;) {
        this.skipWhitespaceAndComments();
        if (this.peek() === "}") {
          this.pos += 1;
          return table;
        }
        const key = this.readKey();
        this.skipWhitespaceAndComments();
        if (this.peek() !== "=") throw new TomlParseError("expected '=' in inline table");
        this.pos += 1;
        table[key] = this.readValue();
        this.skipWhitespaceAndComments();
        if (this.peek() === ",") {
          this.pos += 1;
          continue;
        }
        if (this.peek() === "}") {
          this.pos += 1;
          return table;
        }
        throw new TomlParseError("expected ',' or '}' in inline table");
      }
    }
    const bare = this.readBare();
    if (bare === "true") return true;
    if (bare === "false") return false;
    if (/^[+-]?\d+$/.test(bare)) return Number.parseInt(bare, 10);
    if (/^[+-]?\d+\.\d+$/.test(bare)) return Number.parseFloat(bare);
    return bare;
  }

  readKey(): string {
    this.skipWhitespaceAndComments();
    const ch = this.peek();
    if (ch === '"') {
      this.pos += 1;
      return this.readBasicString(false);
    }
    if (ch === "'") {
      this.pos += 1;
      return this.readLiteralString(false);
    }
    const start = this.pos;
    while (this.pos < this.text.length && /[A-Za-z0-9_-]/.test(this.text[this.pos]!)) {
      this.pos += 1;
    }
    if (this.pos === start) throw new TomlParseError("expected a key");
    return this.text.slice(start, this.pos);
  }
}

function ensureTable(root: TomlTable, path: string[]): TomlTable {
  let current = root;
  for (const part of path) {
    const existing = current[part];
    if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      current = existing as TomlTable;
    } else {
      const next: TomlTable = {};
      current[part] = next;
      current = next;
    }
  }
  return current;
}

/** Parse the TOML subset described at the top of this file. */
export function parseTomlSubset(text: string): TomlTable {
  const root: TomlTable = {};
  let current: TomlTable | null = root;
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const reader = new ValueReader(source, 0);

  while (reader.pos < source.length) {
    // Skip blank lines and comments at the start of a line.
    while (reader.pos < source.length && /[ \t\n]/.test(source[reader.pos]!)) reader.pos += 1;
    if (reader.pos >= source.length) break;
    if (source[reader.pos] === "#") {
      while (reader.pos < source.length && source[reader.pos] !== "\n") reader.pos += 1;
      continue;
    }
    if (source[reader.pos] === "[") {
      const lineEnd = source.indexOf("\n", reader.pos);
      const end = lineEnd < 0 ? source.length : lineEnd;
      const header = stripComment(source.slice(reader.pos, end)).trim();
      reader.pos = end;
      if (header.startsWith("[[")) {
        current = null;
        continue;
      }
      if (!header.endsWith("]")) throw new TomlParseError(`malformed table header: ${header}`);
      const path = splitKeyPath(header.slice(1, -1));
      current = ensureTable(root, path);
      continue;
    }
    if (current === null) {
      // Inside a skipped array-of-tables section.
      const lineEnd = source.indexOf("\n", reader.pos);
      reader.pos = lineEnd < 0 ? source.length : lineEnd + 1;
      continue;
    }
    const keyPath: string[] = [reader.readKey()];
    for (;;) {
      while (reader.pos < source.length && /[ \t]/.test(source[reader.pos]!)) reader.pos += 1;
      if (source[reader.pos] !== ".") break;
      reader.pos += 1;
      keyPath.push(reader.readKey());
    }
    while (reader.pos < source.length && /[ \t]/.test(source[reader.pos]!)) reader.pos += 1;
    if (source[reader.pos] !== "=") {
      throw new TomlParseError(`expected '=' after key '${keyPath.join(".")}'`);
    }
    reader.pos += 1;
    const value = reader.readValue();
    if (keyPath.length === 1) {
      current[keyPath[0]!] = value;
    } else {
      const target = ensureTable(current, keyPath.slice(0, -1));
      target[keyPath[keyPath.length - 1]!] = value;
    }
    // Advance to the end of the line (or past the value for multi-line values).
    while (reader.pos < source.length && /[ \t]/.test(source[reader.pos]!)) reader.pos += 1;
    if (source[reader.pos] === "#") {
      while (reader.pos < source.length && source[reader.pos] !== "\n") reader.pos += 1;
    }
    if (source[reader.pos] === "\n") reader.pos += 1;
  }
  return root;
}
