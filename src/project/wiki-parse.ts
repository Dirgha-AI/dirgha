/**
 * Static source and manifest parsing for the Repo Wiki generator.
 *
 * No parser dependencies and no model calls: symbols/imports come from
 * conservative line-oriented regexes over comment-stripped source. When
 * a construct is not recognised it is omitted, never guessed — unknown
 * tech-stack fields are reported as the literal string "unknown".
 */

export type SourceLanguage =
  | "typescript"
  | "javascript"
  | "python"
  | "rust"
  | "go"
  | "unknown";

const TS_EXT = [".ts", ".tsx", ".mts", ".cts"];
const JS_EXT = [".js", ".jsx", ".mjs", ".cjs"];

export function languageForPath(path: string): SourceLanguage {
  const lower = path.toLowerCase();
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".rs")) return "rust";
  if (lower.endsWith(".go")) return "go";
  if (TS_EXT.some((ext) => lower.endsWith(ext))) return "typescript";
  if (JS_EXT.some((ext) => lower.endsWith(ext))) return "javascript";
  return "unknown";
}

/** Languages whose symbols/imports the static extractor understands. */
export function isParsedSource(path: string): boolean {
  const lang = languageForPath(path);
  return lang === "typescript" || lang === "javascript" || lang === "python";
}

export interface ParsedSource {
  language: SourceLanguage;
  exports: string[];
  imports: string[];
}

/**
 * Strip comments while preserving string literals so `export` text inside
 * a comment is never reported as a real symbol. Handles TS/JS line/block
 * comments and Python `#` comments; template literals are treated as
 * quoted strings (no interpolation parsing).
 */
function stripComments(text: string, language: SourceLanguage): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < text.length) {
          out += text[i + 1];
          i += 2;
          continue;
        }
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || (language !== "python" && ch === "`")) {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (language === "python") {
      if (ch === "#") {
        while (i < text.length && text[i] !== "\n") i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].filter((v) => v.length > 0).sort();
}

function parseTypeScriptImports(text: string): string[] {
  const imports: string[] = [];
  const staticFrom =
    /\bimport\s+(?:type\s+)?(?:[^;'"()]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const match of text.matchAll(staticFrom)) {
    imports.push(match[1]);
  }
  const reExport = /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(reExport)) {
    imports.push(match[1]);
  }
  for (const match of text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    imports.push(match[1]);
  }
  for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    imports.push(match[1]);
  }
  return uniqueSorted(imports);
}

function parseTypeScriptExports(text: string): string[] {
  const exports: string[] = [];
  const decl =
    /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of text.matchAll(decl)) {
    exports.push(match[1]);
  }
  const defaultIdent =
    /^\s*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/gm;
  for (const match of text.matchAll(defaultIdent)) {
    if (match[1] !== "function" && match[1] !== "class") {
      exports.push(match[1]);
    }
  }
  const named = /^\s*export\s+(?:type\s+)?\{([^}]*)\}/gm;
  for (const match of text.matchAll(named)) {
    for (const part of match[1].split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "");
      if (!cleaned) continue;
      const asMatch = cleaned.match(/^(?:[A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      const name = asMatch ? asMatch[1] : cleaned;
      if (/^[A-Za-z_$][\w$]*$/.test(name)) exports.push(name);
    }
  }
  const cjs =
    /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g;
  for (const match of text.matchAll(cjs)) {
    exports.push(match[1]);
  }
  return uniqueSorted(exports);
}

function parsePythonImports(text: string): string[] {
  const imports: string[] = [];
  for (const match of text.matchAll(/^\s*from\s+([.\w]+)\s+import\s+/gm)) {
    imports.push(match[1]);
  }
  for (const match of text.matchAll(/^\s*import\s+([^\n#]+)/gm)) {
    for (const part of match[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0]?.trim() ?? "";
      if (/^[A-Za-z_][\w.]*$/.test(name)) imports.push(name);
    }
  }
  return uniqueSorted(imports);
}

function parsePythonExports(text: string): string[] {
  const exports: string[] = [];
  const allMatch = text.match(/^__all__\s*=\s*\[([\s\S]*?)\]/m);
  if (allMatch) {
    for (const match of allMatch[1].matchAll(/["']([^"']+)["']/g)) {
      exports.push(match[1]);
    }
    return uniqueSorted(exports);
  }
  for (const match of text.matchAll(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm)) {
    if (!match[1].startsWith("_")) exports.push(match[1]);
  }
  for (const match of text.matchAll(/^class\s+([A-Za-z_]\w*)\b/gm)) {
    if (!match[1].startsWith("_")) exports.push(match[1]);
  }
  return uniqueSorted(exports);
}

export function parseSource(path: string, content: string): ParsedSource {
  const language = languageForPath(path);
  const stripped = stripComments(content, language);
  if (language === "typescript" || language === "javascript") {
    return {
      language,
      exports: parseTypeScriptExports(stripped),
      imports: parseTypeScriptImports(stripped),
    };
  }
  if (language === "python") {
    return {
      language,
      exports: parsePythonExports(stripped),
      imports: parsePythonImports(stripped),
    };
  }
  return { language, exports: [], imports: [] };
}
