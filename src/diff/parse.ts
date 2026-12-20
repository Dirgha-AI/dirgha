/**
 * Unified diff parser.
 *
 * Handles output from `git diff --no-color --no-ext-diff --no-textconv`
 * as well as the bare `---`/`+++`/`@@` patches emitted by the file-edit
 * tools (used for the `last-turn` scope). The parser is deliberately
 * tolerant: unknown header lines are ignored, hunk line counts drive
 * parsing so content lines that look like headers (`--- x`, `+++ y`)
 * stay inside the hunk, and duplicate paths are merged.
 */

import type {
  DiffFile,
  DiffFileStatus,
  DiffHunk,
  DiffSnapshot,
  DiffScope,
} from './types.js';

interface MutableFile extends DiffFile {
  sawPlusHeader?: boolean;
  pendingOldPath?: string;
}

const HUNK_RX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripCR(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function cleanHeaderPath(raw: string): string | undefined {
  let value = raw.trim();
  // Git may quote paths containing special characters: "a/foo bar"
  if (
    value.length >= 2 &&
    value.startsWith('"') &&
    value.endsWith('"')
  ) {
    value = value.slice(1, -1);
  }
  // Timestamps can follow a tab in hand-written diffs.
  const tab = value.indexOf('\t');
  if (tab !== -1) value = value.slice(0, tab);
  if (value === '/dev/null') return undefined;
  if (value.startsWith('a/')) value = value.slice(2);
  else if (value.startsWith('b/')) value = value.slice(2);
  return value || undefined;
}

function pathsFromGitLine(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice('diff --git '.length);
  // Standard git format is `a/<old> b/<new>`. Paths with spaces are
  // ambiguous without quoting; use the ` b/` separator closest to the
  // middle-right when possible.
  if (rest.startsWith('a/')) {
    const sep = rest.indexOf(' b/');
    if (sep !== -1) {
      return {
        oldPath: rest.slice(2, sep),
        newPath: rest.slice(sep + 3),
      };
    }
  }
  const parts = rest.split(' ');
  if (parts.length >= 2) {
    const oldPath = parts[0]!.replace(/^a\//, '');
    const newPath = parts[parts.length - 1]!.replace(/^b\//, '');
    return { oldPath, newPath };
  }
  return null;
}

function newFile(path: string, status: DiffFileStatus = 'modified'): MutableFile {
  return {
    path,
    status,
    additions: 0,
    deletions: 0,
    hunks: [],
  };
}

function recomputeStats(file: MutableFile): void {
  let additions = 0;
  let deletions = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') additions++;
      else if (line.kind === 'del') deletions++;
    }
  }
  file.additions = additions;
  file.deletions = deletions;
}

/**
 * Parse a unified diff patch into file entries. Returns files in patch
 * order, with duplicate paths merged into a single entry.
 */
export function parseUnifiedDiff(
  patch: string,
  opts: { maxLines?: number } = {},
): {
  files: DiffFile[];
  truncated: boolean;
  omittedLines: number;
  totalLines: number;
} {
  const rawLines = patch.split('\n');
  // Drop the trailing empty element produced by a final newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const maxLines = opts.maxLines ?? 20_000;
  const totalLines = rawLines.length;
  const truncated = totalLines > maxLines;
  const lines = truncated ? rawLines.slice(0, maxLines) : rawLines;
  const omittedLines = truncated ? totalLines - maxLines : 0;

  const parsed: DiffFile[] = [];
  let current: MutableFile | null = null;
  let currentHunk: (DiffHunk & { remainingOld: number; remainingNew: number }) | null =
    null;
  let oldLine = 0;
  let newLine = 0;

  const finishHunk = (): void => {
    currentHunk = null;
  };

  const finishFile = (): void => {
    finishHunk();
    if (!current) return;
    const path = current.path || current.oldPath;
    if (!path) {
      current = null;
      return;
    }
    if (!current.path) current.path = path;
    if (!current.oldPath && current.status === 'renamed') {
      current.oldPath = path;
    }
    recomputeStats(current);
    const out: MutableFile = current;
    delete out.sawPlusHeader;
    delete out.pendingOldPath;
    if (out.hunks.length > 0 || out.binary || out.truncated) {
      const existing = parsed.find((f) => f.path === out.path);
      if (existing) {
        existing.hunks.push(...out.hunks);
        existing.binary = existing.binary || out.binary;
        existing.truncated = existing.truncated || out.truncated;
        existing.note = existing.note ?? out.note;
        if (existing.status === 'unknown') existing.status = out.status;
        recomputeStats(existing);
      } else {
        parsed.push(out);
      }
    }
    current = null;
  };

  const startFileFromBareHeaders = (): MutableFile => {
    finishFile();
    current = newFile('');
    return current;
  };

  let i = 0;
  while (i < lines.length) {
    const raw = stripCR(lines[i]!);
    i++;

    // 1. Inside an active hunk: line counts decide when the hunk ends.
    if (currentHunk) {
      if (raw.startsWith('\\')) {
        currentHunk.lines.push({ kind: 'meta', text: raw.slice(1).trim() });
        continue;
      }
      const remaining =
        currentHunk.remainingOld > 0 || currentHunk.remainingNew > 0;
      if (remaining) {
        if (raw.startsWith('+')) {
          currentHunk.lines.push({
            kind: 'add',
            text: raw.slice(1),
            newNo: newLine++,
          });
          currentHunk.remainingNew--;
          continue;
        }
        if (raw.startsWith('-')) {
          currentHunk.lines.push({
            kind: 'del',
            text: raw.slice(1),
            oldNo: oldLine++,
          });
          currentHunk.remainingOld--;
          continue;
        }
        if (raw.startsWith(' ') || raw === '') {
          currentHunk.lines.push({
            kind: 'context',
            text: raw.length > 0 ? raw.slice(1) : '',
            oldNo: oldLine++,
            newNo: newLine++,
          });
          currentHunk.remainingOld--;
          currentHunk.remainingNew--;
          if (currentHunk.remainingOld === 0 && currentHunk.remainingNew === 0) {
            finishHunk();
          }
          continue;
        }
        // Malformed or a new file header appeared before counts were
        // satisfied: close the hunk and reprocess this line below.
        finishHunk();
        i--;
        continue;
      }
      // Counts exhausted; allow trailing meta line, otherwise reprocess.
      if (raw.startsWith('\\')) {
        currentHunk.lines.push({ kind: 'meta', text: raw.slice(1).trim() });
        continue;
      }
      finishHunk();
      i--;
      continue;
    }

    // 2. File-level headers.
    if (raw.startsWith('diff --git ')) {
      finishFile();
      const paths = pathsFromGitLine(raw);
      current = newFile(paths?.newPath ?? '', 'modified');
      if (paths) current.oldPath = paths.oldPath;
      continue;
    }
    if (raw.startsWith('new file mode ')) {
      if (!current) current = newFile('');
      current.status = 'added';
      continue;
    }
    if (raw.startsWith('deleted file mode ')) {
      if (!current) current = newFile('');
      current.status = 'deleted';
      continue;
    }
    if (raw.startsWith('rename from ')) {
      if (!current) current = newFile('');
      current.oldPath = raw.slice('rename from '.length).trim();
      current.status = 'renamed';
      continue;
    }
    if (raw.startsWith('rename to ')) {
      if (!current) current = newFile('');
      current.path = raw.slice('rename to '.length).trim();
      current.status = 'renamed';
      continue;
    }
    if (
      raw.startsWith('index ') ||
      raw.startsWith('old mode ') ||
      raw.startsWith('new mode ') ||
      raw.startsWith('similarity index ') ||
      raw.startsWith('dissimilarity index ')
    ) {
      continue;
    }
    if (
      raw.startsWith('Binary files ') ||
      raw === 'GIT binary patch'
    ) {
      if (!current) current = newFile('');
      current.binary = true;
      continue;
    }
    if (raw.startsWith('--- ')) {
      const oldPath = cleanHeaderPath(raw.slice(4));
      // A new bare `---` after a completed file header starts a new file.
      if (!current || current.sawPlusHeader) {
        startFileFromBareHeaders();
      }
      if (oldPath === undefined) {
        // /dev/null => new file
        current!.status = 'added';
        current!.pendingOldPath = undefined;
      } else {
        current!.pendingOldPath = oldPath;
        if (!current!.oldPath) current!.oldPath = oldPath;
      }
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const newPath = cleanHeaderPath(raw.slice(4));
      if (!current) current = newFile('');
      current.sawPlusHeader = true;
      if (newPath === undefined) {
        current.status = 'deleted';
        if (!current.path) current.path = current.pendingOldPath ?? '';
      } else {
        current.path = newPath;
        if (!current.oldPath) {
          current.oldPath = current.pendingOldPath;
        }
        if (current.status !== 'added' && current.status !== 'renamed') {
          current.status = 'modified';
        }
      }
      continue;
    }

    // 3. Hunk header.
    const hunkMatch = HUNK_RX.exec(raw);
    if (hunkMatch) {
      if (!current) current = newFile('');
      const oldStart = Number(hunkMatch[1]);
      const oldCount = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      const newStart = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      const hunk: DiffHunk & { remainingOld: number; remainingNew: number } = {
        header: raw,
        oldStart,
        oldLines: oldCount,
        newStart,
        newLines: newCount,
        lines: [],
        remainingOld: oldCount,
        remainingNew: newCount,
      };
      current.hunks.push(hunk);
      currentHunk = hunk;
      oldLine = oldStart;
      newLine = newStart;
      if (oldCount === 0 && newCount === 0) finishHunk();
      continue;
    }

    // Unknown line outside a hunk: ignore (covers commit-message style
    // preambles and git extended headers we don't render).
  }
  finishFile();

  return { files: parsed, truncated, omittedLines, totalLines };
}

/**
 * Build a DiffSnapshot from a raw patch string (used by `last-turn`).
 * Returns an honest empty snapshot when the patch has no parseable files.
 */
export function snapshotFromPatch(
  patch: string | null | undefined,
  scope: DiffScope,
  opts: { maxLines?: number; base?: string; emptyReason?: string } = {},
): DiffSnapshot {
  if (!patch || patch.trim().length === 0) {
    return {
      scope,
      base: opts.base,
      files: [],
      emptyReason:
        opts.emptyReason ??
        (scope === 'last-turn'
          ? 'No last-turn diff available (no file edits recorded in the previous turn).'
          : 'No changes.'),
    };
  }
  const result = parseUnifiedDiff(patch, { maxLines: opts.maxLines });
  if (result.files.length === 0) {
    return {
      scope,
      base: opts.base,
      files: [],
      emptyReason:
        opts.emptyReason ??
        'No changes in the recorded diff.',
    };
  }
  return {
    scope,
    base: opts.base,
    files: result.files,
    truncated: result.truncated || undefined,
    omittedLines: result.omittedLines || undefined,
  };
}
