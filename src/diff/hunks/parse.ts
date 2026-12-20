/**
 * Unified diff parser for hunk-level review.
 *
 * Accepts `git diff` output as well as bare `---`/`+++`/`@@` patches. The
 * parser is strict where it matters for applying: every hunk's body must
 * match the line counts in its header, so a truncated or corrupted patch
 * is reported instead of being guessed at. Header noise (`index`,
 * modes, similarity, rename metadata, binary markers) is recorded or
 * skipped, never treated as hunk content.
 *
 * Hunk ids are content-addressed: `${index + 1}:${hash12}` where the hash
 * covers the file path, hunk index, header and body lines. Re-parsing the
 * same patch always yields the same ids.
 */

import { createHash } from "node:crypto";
import type {
  ParsedPatch,
  PatchFile,
  PatchHunk,
  PatchLine,
} from "./types.js";

const HUNK_RX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const META_HEADER_RX =
  /^(index |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |deleted file mode |new file mode |new file |gone file )/;

interface MutableFile extends PatchFile {
  minusSeen: boolean;
  plusSeen: boolean;
  oldNull: boolean;
  newNull: boolean;
  oldHeaderPath?: string;
  newHeaderPath?: string;
}

function stripCR(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function unquoteGitPath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) {
    return raw;
  }
  const inner = raw.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) break;
    i++;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "t":
        out += "\t";
        break;
      case "r":
        out += "\r";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      default:
        out += next;
        break;
    }
  }
  return out;
}

/**
 * Normalise a path field from a diff header: unquote, drop a trailing
 * timestamp, map `/dev/null` to undefined, strip a single `a/` or `b/`.
 */
export function parsePatchPath(raw: string): string | undefined {
  let value = raw.trim();
  if (value.startsWith('"')) value = unquoteGitPath(value);
  const tab = value.indexOf("\t");
  if (tab !== -1 && !value.startsWith('"')) value = value.slice(0, tab);
  if (value === "/dev/null" || value === "") return undefined;
  if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  return value || undefined;
}

function pathsFromGitHeader(line: string): { oldPath?: string; newPath?: string } {
  const rest = line.slice("diff --git ".length).trim();
  if (rest.startsWith('"')) {
    // Quoted form: "a/old" "b/new"
    const match = /^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/.exec(rest);
    if (match) {
      return {
        oldPath: parsePatchPath(match[1]!),
        newPath: parsePatchPath(match[2]!),
      };
    }
  }
  const sep = rest.indexOf(" b/");
  if (sep !== -1) {
    return {
      oldPath: parsePatchPath(rest.slice(0, sep)),
      newPath: parsePatchPath(rest.slice(sep + 1)),
    };
  }
  const parts = rest.split(" ");
  if (parts.length >= 2) {
    return {
      oldPath: parsePatchPath(parts[0]!),
      newPath: parsePatchPath(parts[parts.length - 1]!),
    };
  }
  return { oldPath: parsePatchPath(rest), newPath: undefined };
}

function newFile(path: string): MutableFile {
  return {
    path,
    status: "modified",
    hunks: [],
    binary: false,
    minusSeen: false,
    plusSeen: false,
    oldNull: false,
    newNull: false,
  };
}

export function hunkHash(
  path: string,
  index: number,
  header: string,
  lines: PatchLine[],
): string {
  const h = createHash("sha256");
  h.update(`${path}\0${index}\0${header}\0`);
  for (const line of lines) h.update(`${line.kind}\0${line.text}\0`);
  return h.digest("hex").slice(0, 12);
}

function finaliseFile(file: MutableFile): void {
  const gitOld = file.oldPath;
  const gitNew = file.path === "(unknown)" ? undefined : file.path;
  const oldPath = file.minusSeen ? file.oldHeaderPath : (file.oldHeaderPath ?? gitOld);
  const newPath = file.plusSeen ? file.newHeaderPath : (file.newHeaderPath ?? gitNew);

  if (file.minusSeen && file.oldNull && file.plusSeen && !file.newNull) {
    file.status = "added";
    file.path = newPath ?? gitNew ?? "(unknown)";
    delete file.oldPath;
  } else if (file.plusSeen && file.newNull && file.minusSeen && !file.oldNull) {
    file.status = "deleted";
    file.path = oldPath ?? gitOld ?? "(unknown)";
    file.oldPath = file.path;
  } else if (oldPath && newPath && oldPath !== newPath) {
    file.status = "renamed";
    file.path = newPath;
    file.oldPath = oldPath;
  } else {
    file.status = "modified";
    file.path = newPath ?? oldPath ?? gitNew ?? gitOld ?? file.path;
    delete file.oldPath;
  }

  delete (file as Partial<MutableFile>).minusSeen;
  delete (file as Partial<MutableFile>).plusSeen;
  delete (file as Partial<MutableFile>).oldNull;
  delete (file as Partial<MutableFile>).newNull;
  delete (file as Partial<MutableFile>).oldHeaderPath;
  delete (file as Partial<MutableFile>).newHeaderPath;

  // Ids are content-addressed with the final path: hunks are parsed before
  // the file status/path is resolved, so recompute once at the end.
  for (const hunk of file.hunks) {
    hunk.hash = hunkHash(file.path, hunk.index, hunk.header, hunk.lines);
    hunk.id = `${hunk.index + 1}:${hunk.hash}`;
  }
}

/**
 * Parse a unified diff into files and hunks. Structural problems land in
 * `errors`; callers that intend to apply the patch must treat a non-empty
 * error list as a hard refusal.
 */
export function parseUnifiedPatch(patch: string): ParsedPatch {
  const rawLines = patch.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const lines = rawLines.map(stripCR);

  const files: MutableFile[] = [];
  const errors: string[] = [];
  let current: MutableFile | null = null;
  let i = 0;

  const startFile = (path: string): MutableFile => {
    const file = newFile(path);
    files.push(file);
    return file;
  };

  while (i < lines.length) {
    const line = lines[i]!;

    if (line.startsWith("diff --git ")) {
      const { oldPath, newPath } = pathsFromGitHeader(line);
      current = startFile(newPath ?? oldPath ?? "(unknown)");
      current.oldPath = oldPath;
      i++;
      continue;
    }

    if (line.startsWith("--- ")) {
      // A `---` header with no preceding `diff --git` starts a new file.
      if (!current || current.plusSeen || current.hunks.length > 0) {
        current = startFile("(unknown)");
      }
      current.minusSeen = true;
      current.oldNull = line.slice(4).trim() === "/dev/null";
      current.oldHeaderPath = parsePatchPath(line.slice(4));
      i++;
      continue;
    }

    if (line.startsWith("+++ ")) {
      if (!current) {
        current = startFile("(unknown)");
        errors.push(`"+++" header without a preceding file header (line ${i + 1})`);
      }
      current.plusSeen = true;
      current.newNull = line.slice(4).trim() === "/dev/null";
      current.newHeaderPath = parsePatchPath(line.slice(4));
      i++;
      continue;
    }

    if (line.startsWith("@@")) {
      if (!current) {
        errors.push(`hunk without a file header (line ${i + 1})`);
        i++;
        continue;
      }
      const match = HUNK_RX.exec(line);
      if (!match) {
        errors.push(`malformed hunk header at line ${i + 1}: ${line}`);
        i++;
        continue;
      }
      const header = line;
      const oldStart = Number(match[1]);
      const oldLines = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newLines = match[4] === undefined ? 1 : Number(match[4]);

      const body: PatchLine[] = [];
      let oldLeft = oldLines;
      let newLeft = newLines;
      i++;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
        const raw = lines[i]!;
        const prefix = raw[0];
        if (prefix === " ") {
          body.push({ kind: "context", text: raw.slice(1) });
          oldLeft--;
          newLeft--;
        } else if (prefix === "-") {
          body.push({ kind: "del", text: raw.slice(1) });
          oldLeft--;
        } else if (prefix === "+") {
          body.push({ kind: "add", text: raw.slice(1) });
          newLeft--;
        } else if (prefix === "\\") {
          body.push({ kind: "meta", text: raw });
        } else {
          errors.push(
            `unexpected line inside hunk at line ${i + 1}: ${JSON.stringify(raw.slice(0, 80))}`,
          );
          break;
        }
        if (oldLeft < 0 || newLeft < 0) {
          errors.push(
            `hunk at line ${i + 1} has more lines than its header declares`,
          );
          break;
        }
        i++;
      }
      // A "\ No newline at end of file" marker may follow the counted body.
      while (i < lines.length && lines[i]!.startsWith("\\")) {
        body.push({ kind: "meta", text: lines[i]! });
        i++;
      }
      if (oldLeft !== 0 || newLeft !== 0) {
        errors.push(
          `hunk ${current.hunks.length + 1} in ${current.path} is truncated: header declares -${oldLines}/+${newLines}, body has ${oldLines - oldLeft}/${newLines - newLeft} (line ${i + 1})`,
        );
      }
      const hunk: PatchHunk = {
        index: current.hunks.length,
        header,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: body,
        hash: hunkHash(current.path, current.hunks.length, header, body),
        id: "",
      };
      hunk.id = `${hunk.index + 1}:${hunk.hash}`;
      current.hunks.push(hunk);
      continue;
    }

    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      if (current) current.binary = true;
      i++;
      continue;
    }

    if (line.startsWith("\\")) {
      // Stray no-newline marker outside a hunk: harmless header noise.
      i++;
      continue;
    }

    if (META_HEADER_RX.test(line)) {
      i++;
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    errors.push(
      `unexpected line ${i + 1}: ${JSON.stringify(line.slice(0, 80))}`,
    );
    i++;
  }

  for (const file of files) finaliseFile(file);
  return { files, errors };
}

/** Flatten a parsed patch into addressable hunk references. */
export function listHunks(patch: ParsedPatch): import("./types.js").HunkRef[] {
  const refs: import("./types.js").HunkRef[] = [];
  for (let fileIndex = 0; fileIndex < patch.files.length; fileIndex++) {
    const file = patch.files[fileIndex]!;
    for (const hunk of file.hunks) {
      let additions = 0;
      let deletions = 0;
      for (const line of hunk.lines) {
        if (line.kind === "add") additions++;
        else if (line.kind === "del") deletions++;
      }
      refs.push({
        ordinal: refs.length + 1,
        fileIndex,
        hunkIndex: hunk.index,
        path: file.path,
        header: hunk.header,
        id: hunk.id,
        additions,
        deletions,
      });
    }
  }
  return refs;
}
