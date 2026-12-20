/**
 * Unified diff parser for the mobile diff review layout.
 * Pure functions, no DOM or network access.
 */

export type DiffLineKind = "context" | "add" | "del" | "meta";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export type DiffFileStatus = "modified" | "added" | "deleted" | "renamed";

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  binary: boolean;
}

export interface DiffSummary {
  files: number;
  additions: number;
  deletions: number;
}

function stripPrefix(path: string): string {
  if (path === "/dev/null") return path;
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

function parseHunkHeader(header: string): {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
} | null {
  const match = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(header);
  if (!match) return null;
  return {
    oldStart: Number(match[1]),
    oldLines: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newLines: match[4] === undefined ? 1 : Number(match[4]),
  };
}

interface MutableFile {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  binary: boolean;
}

export function parseUnifiedDiff(patch: string): DiffFile[] {
  const files: MutableFile[] = [];
  const lines = patch.replace(/\r\n?/g, "\n").split("\n");
  let current: MutableFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let pendingOldPath: string | undefined;

  const ensureFile = (): MutableFile => {
    if (!current) {
      current = {
        path: pendingOldPath ?? "unknown",
        status: "modified",
        additions: 0,
        deletions: 0,
        hunks: [],
        binary: false,
      };
      files.push(current);
    }
    return current;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      const oldPath = match ? match[1] : undefined;
      const newPath = match ? match[2] : undefined;
      current = {
        path: newPath ?? oldPath ?? "unknown",
        oldPath: oldPath && newPath && oldPath !== newPath ? oldPath : undefined,
        status: oldPath && newPath && oldPath !== newPath ? "renamed" : "modified",
        additions: 0,
        deletions: 0,
        hunks: [],
        binary: false,
      };
      files.push(current);
      currentHunk = null;
      pendingOldPath = undefined;
      continue;
    }

    if (line.startsWith("--- ")) {
      const oldPath = stripPrefix(line.slice(4).trim());
      if (!current || current.hunks.length > 0) {
        current = {
          path: oldPath === "/dev/null" ? "unknown" : oldPath,
          status: oldPath === "/dev/null" ? "added" : "modified",
          additions: 0,
          deletions: 0,
          hunks: [],
          binary: false,
        };
        files.push(current);
      } else if (oldPath === "/dev/null") {
        current.status = "added";
      } else if (current.path !== oldPath && current.path !== "unknown") {
        current.oldPath = oldPath;
        current.status = "renamed";
      }
      pendingOldPath = oldPath === "/dev/null" ? undefined : oldPath;
      currentHunk = null;
      continue;
    }

    if (line.startsWith("+++ ")) {
      const newPath = stripPrefix(line.slice(4).trim());
      const file = ensureFile();
      if (newPath === "/dev/null") {
        file.status = "deleted";
      } else {
        if (file.status !== "deleted") {
          if (file.path === "unknown" || file.path.startsWith("a/")) file.path = newPath;
          else if (file.path !== newPath) {
            file.oldPath = file.oldPath ?? file.path;
            file.path = newPath;
            file.status = "renamed";
          }
        }
      }
      currentHunk = null;
      continue;
    }

    if (line.startsWith("new file mode")) {
      ensureFile().status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      ensureFile().status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      const file = ensureFile();
      file.oldPath = line.slice("rename from ".length).trim();
      file.status = "renamed";
      continue;
    }
    if (line.startsWith("rename to ")) {
      const file = ensureFile();
      file.path = line.slice("rename to ".length).trim();
      file.status = "renamed";
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      ensureFile().binary = true;
      continue;
    }

    if (line.startsWith("@@ ")) {
      const file = ensureFile();
      const parsed = parseHunkHeader(line);
      if (!parsed) continue;
      currentHunk = {
        header: line,
        oldStart: parsed.oldStart,
        oldLines: parsed.oldLines,
        newStart: parsed.newStart,
        newLines: parsed.newLines,
        lines: [],
      };
      file.hunks.push(currentHunk);
      oldLine = parsed.oldStart;
      newLine = parsed.newStart;
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith("+")) {
      currentHunk.lines.push({
        kind: "add",
        text: line.slice(1),
        newLine,
      });
      newLine += 1;
      ensureFile().additions += 1;
      continue;
    }
    if (line.startsWith("-")) {
      currentHunk.lines.push({
        kind: "del",
        text: line.slice(1),
        oldLine,
      });
      oldLine += 1;
      ensureFile().deletions += 1;
      continue;
    }
    if (line.startsWith(" ")) {
      currentHunk.lines.push({
        kind: "context",
        text: line.slice(1),
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
      continue;
    }
    if (line.startsWith("\\")) {
      currentHunk.lines.push({ kind: "meta", text: line });
      continue;
    }
  }

  return files.map((file) => ({
    path: file.path,
    ...(file.oldPath ? { oldPath: file.oldPath } : {}),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    hunks: file.hunks,
    binary: file.binary,
  }));
}

export function summarizeDiff(files: readonly DiffFile[]): DiffSummary {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { files: files.length, additions, deletions };
}
