/**
 * pr/diff.ts — deterministic unified-diff parser for guided review.
 *
 * Parses `git diff` output into files and hunks with old/new line numbers so
 * annotations can be associated with a hunk and rendered step by step.
 */

export interface DiffLine {
  kind: 'context' | 'add' | 'del' | 'no-newline';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  raw: string;
}

export interface DiffHunk {
  index: number;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
  patch: string;
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  path: string;
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'binary';
  hunks: DiffHunk[];
  rawHeader: string;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function stripPrefix(value: string): string {
  if (value === '/dev/null') return value;
  if (value.startsWith('a/') || value.startsWith('b/')) return value.slice(2);
  return value;
}

function parseHeaderPaths(line: string): { oldPath: string; newPath: string } | null {
  // `diff --git a/foo b/foo` (quoted paths are rare; handle simple spaces via last token).
  if (!line.startsWith('diff --git ')) return null;
  const rest = line.slice('diff --git '.length).trim();
  const match = /^(a\/\S+) (b\/\S+)$/.exec(rest);
  if (match) return { oldPath: stripPrefix(match[1]!), newPath: stripPrefix(match[2]!) };
  const tokens = rest.split(' ');
  if (tokens.length >= 2) {
    return {
      oldPath: stripPrefix(tokens[0]!),
      newPath: stripPrefix(tokens[tokens.length - 1]!),
    };
  }
  return null;
}

/** Parse unified diff text into files and hunks. Never throws on unknown headers. */
export function parseUnifiedDiff(diffText: string): DiffFile[] {
  const lines = diffText.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let hunkRaw: string[] = [];
  let oldLine = 0;
  let newLine = 0;
  let hunkCounter = 0;

  const closeHunk = (): void => {
    if (!file || !hunk) return;
    hunk.patch = hunkRaw.join('\n');
    file.hunks.push(hunk);
    hunk = null;
    hunkRaw = [];
  };
  const closeFile = (): void => {
    closeHunk();
    if (file) {
      if (file.oldPath === '/dev/null') file.status = 'added';
      else if (file.newPath === '/dev/null') file.status = 'deleted';
      else if (file.oldPath !== file.newPath && file.oldPath !== '') file.status = 'renamed';
      file.path = file.newPath === '/dev/null' ? file.oldPath : file.newPath;
      files.push(file);
      file = null;
    }
  };

  for (const raw of lines) {
    const gitHeader = parseHeaderPaths(raw);
    if (raw.startsWith('diff --git ') || gitHeader) {
      closeFile();
      const paths = gitHeader ?? { oldPath: '', newPath: '' };
      file = {
        oldPath: paths.oldPath,
        newPath: paths.newPath,
        path: paths.newPath || paths.oldPath,
        status: 'modified',
        hunks: [],
        rawHeader: raw,
      };
      hunkCounter = 0;
      continue;
    }
    if (!file) continue;

    if (raw.startsWith('Binary files ') || raw === 'GIT binary patch') {
      file.status = 'binary';
      continue;
    }
    if (raw.startsWith('--- ')) {
      const value = raw.slice(4).split('\t')[0]!.trim();
      file.oldPath = stripPrefix(value);
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const value = raw.slice(4).split('\t')[0]!.trim();
      file.newPath = stripPrefix(value);
      continue;
    }

    const hunkMatch = HUNK_RE.exec(raw);
    if (hunkMatch) {
      closeHunk();
      hunkCounter += 1;
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[3]!, 10);
      hunk = {
        index: hunkCounter,
        header: raw,
        oldStart: oldLine,
        oldLines: hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1,
        newStart: newLine,
        newLines: hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1,
        lines: [],
        patch: '',
      };
      hunkRaw = [raw];
      continue;
    }
    if (!hunk) {
      file.rawHeader += `\n${raw}`;
      continue;
    }

    hunkRaw.push(raw);
    if (raw.startsWith('+')) {
      hunk.lines.push({ kind: 'add', oldLine: null, newLine, text: raw.slice(1), raw });
      newLine += 1;
    } else if (raw.startsWith('-')) {
      hunk.lines.push({ kind: 'del', oldLine, newLine: null, text: raw.slice(1), raw });
      oldLine += 1;
    } else if (raw.startsWith('\\')) {
      hunk.lines.push({ kind: 'no-newline', oldLine: null, newLine: null, text: raw.slice(1).trim(), raw });
    } else {
      // Context lines start with a space; tolerate a completely empty line.
      const text = raw.startsWith(' ') ? raw.slice(1) : raw;
      hunk.lines.push({ kind: 'context', oldLine, newLine, text, raw });
      oldLine += 1;
      newLine += 1;
    }
  }
  closeFile();
  return files;
}

export function diffFileStats(file: DiffFile): { hunks: number; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') additions += 1;
      else if (line.kind === 'del') deletions += 1;
    }
  }
  return { hunks: file.hunks.length, additions, deletions };
}
