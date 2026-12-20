/**
 * Deterministic repo-relative glob matching shared by knowledge cards,
 * scoped rules, and project memory. Supports `*` (within a path segment),
 * `**` (any number of segments), `?`, and `{a,b}` alternatives.
 */

/** Normalize a repo-relative path to forward slashes without `./` prefix. */
export function normalizeRepoPath(input: string): string {
  let path = input.replace(/\\/g, "/").trim();
  while (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/\/+/g, "/");
  if (path.startsWith("/")) path = path.slice(1);
  if (path.endsWith("/") && path.length > 1) path = path.slice(0, -1);
  return path;
}

function escapeRegexChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** Compile one glob into an anchored RegExp. Invalid braces are literal. */
export function globToRegExp(glob: string): RegExp {
  const pattern = normalizeRepoPath(glob);
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        let j = i;
        while (pattern[j] === "*") j++;
        if (pattern[j] === "/") {
          // `**/` matches zero or more leading path segments.
          out += "(?:.*/)?";
          i = j;
        } else {
          out += ".*";
          i = j - 1;
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    if (ch === "{") {
      const close = pattern.indexOf("}", i);
      if (close > i) {
        const options = pattern
          .slice(i + 1, close)
          .split(",")
          .map((part) => part.split("").map(escapeRegexChar).join(""));
        out += `(?:${options.join("|")})`;
        i = close;
        continue;
      }
      out += "\\{";
      continue;
    }
    out += escapeRegexChar(ch);
  }
  out += "$";
  return new RegExp(out);
}

/** True when the normalized repo-relative path matches the glob. */
export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(normalizeRepoPath(path));
}

/** True when any glob in the list matches the path. */
export function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matchesGlob(path, glob));
}
