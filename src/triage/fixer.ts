/**
 * Deterministic rule-based fixer for common, safe CI failures.
 *
 * The default fixer only makes small local edits inside the isolated worktree:
 *  - undefined identifier that is a one-edit typo of a declared identifier
 *  - undefined identifier exported by a sibling project file (adds import)
 *  - trailing whitespace reported by a linter
 *
 * It never installs dependencies, runs package managers, or touches the
 * network. Anything it does not understand returns `applied: false`, which the
 * staging layer reports honestly as `no_fix`.
 */

import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import type {
  TriageFixContext,
  TriageFixer,
  TriageFixResult,
} from "./types.js";

const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;
const PY_IDENTIFIER_RE = /^[A-Za-z_]\w*$/;
const MAX_FILES_SCAN = 500;
const MAX_FILE_BYTES = 256_000;

function isSafeRelative(relPath: string): boolean {
  if (!relPath || relPath.length > 300) return false;
  if (relPath.includes("\0") || relPath.includes("\\")) return false;
  if (isAbsolute(relPath) || relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  const segments = relPath.split("/");
  return segments.every((s) => s.length > 0 && s !== "." && s !== "..");
}

export function resolveInsideWorkdir(workdir: string, relPath: string): string | null {
  if (!isSafeRelative(relPath)) return null;
  const root = resolve(workdir);
  const target = resolve(root, relPath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.startsWith(`..${sep}`)) {
    return null;
  }
  return target;
}

/** Create the file helpers exposed to scripted fixers. */
export function createFixContext(
  workdir: string,
  repoRoot: string,
  diagnosis: TriageFixContext["diagnosis"],
  listFiles: () => Promise<string[]>,
): TriageFixContext {
  const primary = diagnosis.diagnoses[0];
  if (!primary) throw new Error("triage: fix context requires a diagnosis");
  return {
    workdir,
    repoRoot,
    diagnosis,
    primary,
    async readFile(relPath: string): Promise<string | null> {
      const path = resolveInsideWorkdir(workdir, relPath);
      if (!path) return null;
      try {
        const { readFile } = await import("node:fs/promises");
        const content = await readFile(path, "utf8");
        return content.length > MAX_FILE_BYTES ? content.slice(0, MAX_FILE_BYTES) : content;
      } catch {
        return null;
      }
    },
    async writeFile(relPath: string, content: string): Promise<void> {
      const path = resolveInsideWorkdir(workdir, relPath);
      if (!path) throw new Error(`triage: refusing to write outside worktree: ${relPath}`);
      const { mkdir, writeFile } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, "utf8");
    },
    listFiles,
  };
}

function extractUndefinedSymbol(message: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const patterns = [
    /Cannot find name ['"`]([A-Za-z_$][\w$]*)['"`]/i,
    /name ['"]([A-Za-z_]\w*)['"] is not defined/i,
    /['"]([A-Za-z_]\w*)['"] is not defined/i,
  ];
  for (const re of patterns) {
    const m = re.exec(message);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function declaredIdentifiers(content: string, file: string): string[] {
  const ids = new Set<string>();
  const patterns = [
    /\b(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g,
    /\bdef\s+([A-Za-z_]\w*)\s*\(/g,
    /^\s*([A-Za-z_]\w*)\s*=/gm,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (m[1]) ids.add(m[1]);
    }
  }
  if (file.endsWith(".py")) {
    return [...ids].filter((id) => PY_IDENTIFIER_RE.test(id));
  }
  return [...ids];
}

/** True when a and b differ by one substitution, insertion, deletion or adjacent swap. */
function isOneEdit(a: string, b: string): boolean {
  if (a === b) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    const diffs: number[] = [];
    for (let i = 0; i < la; i += 1) {
      if (a[i] !== b[i]) diffs.push(i);
      if (diffs.length > 2) return false;
    }
    if (diffs.length === 1) return true;
    if (diffs.length === 2) {
      const [i, j] = diffs as [number, number];
      return j === i + 1 && a[i] === b[j] && a[j] === b[i];
    }
    return false;
  }
  const shorter = la < lb ? a : b;
  const longer = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i += 1;
      j += 1;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    j += 1;
  }
  return true;
}

function replaceIdentifier(content: string, from: string, to: string): string {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return content.replace(new RegExp(`\\b${escaped}\\b`, "g"), to);
}

function hasExport(content: string, symbol: string, file: string): boolean {
  const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (file.endsWith(".py")) {
    return new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${esc}\\b`, "m").test(content);
  }
  if (
    new RegExp(
      `\\bexport\\s+(?:async\\s+)?(?:function|const|let|var|class|type|interface|enum)\\s+${esc}\\b`,
    ).test(content)
  ) {
    return true;
  }
  const brace = /\bexport\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = brace.exec(content)) !== null) {
    const names = m[1]!.split(",").map((part) => part.trim().split(/\s+as\s+/)[0]!.trim());
    if (names.includes(symbol)) return true;
  }
  return false;
}

function buildImportSpecifier(fromFile: string, targetFile: string): string | null {
  const fromDir = posix.dirname(fromFile);
  let rel = posix.relative(fromDir === "." ? "" : fromDir, targetFile);
  if (!rel || rel.startsWith("..")) {
    rel = posix.relative(fromDir === "." ? "" : fromDir, targetFile);
  }
  if (!rel || rel.startsWith("..")) return null;
  if (!rel.startsWith(".")) rel = `./${rel}`;
  if (targetFile.endsWith(".py")) return rel.replace(/\.py$/, "").replace(/\//g, ".");
  if (/\.(?:ts|tsx|mts|cts)$/.test(targetFile)) {
    return rel.replace(/\.(?:ts|tsx|mts|cts)$/, ".js");
  }
  return rel;
}

async function findExportedSymbol(
  ctx: TriageFixContext,
  symbol: string,
): Promise<{ file: string; specifier: string } | null> {
  const files = await ctx.listFiles();
  const fromFile = ctx.primary.file;
  if (!fromFile) return null;
  const fromExt = fromFile.endsWith(".py") ? ".py" : null;
  const matches: Array<{ file: string; specifier: string }> = [];
  for (const file of files.slice(0, MAX_FILES_SCAN)) {
    if (file === fromFile) continue;
    if (fromExt && !file.endsWith(".py")) continue;
    if (!fromExt && !/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(file)) continue;
    const content = await ctx.readFile(file);
    if (content === null) continue;
    if (!hasExport(content, symbol, file)) continue;
    let specifier: string;
    if (file.endsWith(".py")) {
      const rel = posix.relative(posix.dirname(fromFile), file).replace(/\.py$/, "");
      specifier = rel.replace(/\//g, ".");
    } else {
      const built = buildImportSpecifier(fromFile, file);
      if (!built) continue;
      specifier = built;
    }
    matches.push({ file, specifier });
    if (matches.length > 1) break;
  }
  return matches.length === 1 ? matches[0]! : null;
}

export const ruleBasedFixer: TriageFixer = async (
  ctx: TriageFixContext,
): Promise<TriageFixResult> => {
  const primary = ctx.primary;
  const file = primary.file;
  const symbol = extractUndefinedSymbol(primary.message, primary.symbol);
  const notes: string[] = [];

  if (file && symbol && (IDENTIFIER_RE.test(symbol) || PY_IDENTIFIER_RE.test(symbol))) {
    const content = await ctx.readFile(file);
    if (content === null) {
      notes.push(`cannot read ${file} inside worktree`);
    } else {
      // Rule 1: one-edit typo of an identifier declared in the same file.
      const declared = declaredIdentifiers(content, file);
      const close = declared.filter((id) => id !== symbol && isOneEdit(id, symbol));
      if (close.length === 1) {
        const fixed = replaceIdentifier(content, symbol, close[0]!);
        if (fixed !== content) {
          await ctx.writeFile(file, fixed);
          return {
            applied: true,
            description: `Corrected undefined identifier "${symbol}" to "${close[0]}" in ${file}`,
            files: [file],
          };
        }
      }

      // Rule 2: symbol is exported by exactly one sibling project file.
      const exported = await findExportedSymbol(ctx, symbol);
      if (exported) {
        const importLine = file.endsWith(".py")
          ? `from ${exported.specifier} import ${symbol}\n`
          : `import { ${symbol} } from "${exported.specifier}";\n`;
        const alreadyImported = new RegExp(
          `^\\s*(?:import|from)\\b[^\\n]*\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
          "m",
        ).test(content);
        if (!alreadyImported) {
          await ctx.writeFile(file, importLine + content);
          return {
            applied: true,
            description: `Added missing import for "${symbol}" from "${exported.file}" in ${file}`,
            files: [file],
          };
        }
        notes.push(`import for "${symbol}" appears present already`);
      }
    }
  }

  // Rule 3: lint trailing whitespace.
  if (
    file &&
    primary.errorClass === "lint" &&
    /trailing whitespace|trailing spaces|no-trailing-spaces/i.test(primary.message)
  ) {
    const content = await ctx.readFile(file);
    if (content !== null) {
      const fixed = content.replace(/[ \t]+$/gm, "");
      if (fixed !== content) {
        await ctx.writeFile(file, fixed);
        return {
          applied: true,
          description: `Removed trailing whitespace in ${file}`,
          files: [file],
        };
      }
    }
  }

  notes.push(`no deterministic fix rule matched [${primary.errorClass}] ${primary.message}`);
  return {
    applied: false,
    description: "No deterministic rule matched the diagnosis",
    notes,
  };
};
