/**
 * Deterministic plain-text diff renderer.
 *
 * The output contains no ANSI escape sequences and no timestamps, so it
 * can be compared byte-for-byte in golden snapshots and safely embedded
 * in both the readline REPL and the Ink TUI. Every line is bounded to
 * the requested width and the total line count is bounded by `height`
 * (or `maxLines`), with an explicit truncation footer.
 */

import type {
  DiffFile,
  DiffLayout,
  DiffLine,
  DiffSnapshot,
} from './types.js';

export const SPLIT_MIN_WIDTH = 100;
export const DEFAULT_WIDTH = 80;
export const DEFAULT_MAX_LINES = 200;

export interface RenderDiffOptions {
  /** Viewport width in columns. Defaults to 80. */
  width?: number;
  /** Viewport height in rows; when set, output is capped to this many lines. */
  height?: number;
  /** Requested layout; `auto` picks split when width >= 100. */
  layout?: DiffLayout;
  /** Wrap long diff lines (default true). When false, truncate with `…`. */
  wordWrap?: boolean;
  /** Explicit line cap (in addition to height). Defaults to 200 when no height. */
  maxLines?: number;
}

export interface RenderedDiff {
  lines: string[];
  /** Actual layout used after width fallback. */
  layout: 'unified' | 'split';
  requestedLayout: DiffLayout;
  truncated: boolean;
  omittedLines: number;
  /** Total lines produced before the viewport cap. */
  totalLines: number;
  width: number;
}

export function resolveLayout(
  requested: DiffLayout,
  width: number,
): 'unified' | 'split' {
  if (requested === 'unified') return 'unified';
  return width >= SPLIT_MIN_WIDTH ? 'split' : 'unified';
}

const ANSI_CSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const ANSI_OSC = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

/** Strip ANSI/control characters so diff content can never inject terminal escapes. */
export function sanitizeDiffText(input: string): string {
  const withoutEscapes = input
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(/\r/g, '');
  let out = '';
  for (const ch of withoutEscapes) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\t') {
      out += '    ';
      continue;
    }
    if (code < 0x20 || code === 0x7f) continue;
    out += ch;
  }
  return out;
}

function expandTabs(input: string, tabSize = 4): string {
  let out = '';
  let col = 0;
  for (const ch of input) {
    if (ch === '\t') {
      const spaces = tabSize - (col % tabSize);
      out += ' '.repeat(spaces);
      col += spaces;
    } else {
      out += ch;
      col += 1;
    }
  }
  return out;
}

function cleanLine(input: string): string {
  return expandTabs(sanitizeDiffText(input));
}

function rtrim(line: string): string {
  return line.replace(/[ ]+$/, '');
}

export function truncateLine(line: string, width: number): string {
  if (width <= 0) return '';
  if (line.length <= width) return line;
  if (width === 1) return '…';
  return `${line.slice(0, width - 1)}…`;
}

/**
 * Greedy word wrap that preserves every character (breaking at the last
 * space within width, or hard-breaking long tokens). No chunk exceeds
 * `width`.
 */
export function wrapText(text: string, width: number): string[] {
  const w = Math.max(1, Math.floor(width));
  if (text.length <= w) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > w) {
    const space = rest.lastIndexOf(' ', w - 1);
    if (space > 0) {
      chunks.push(rest.slice(0, space + 1));
      rest = rest.slice(space + 1);
    } else {
      chunks.push(rest.slice(0, w));
      rest = rest.slice(w);
    }
  }
  if (rest.length > 0 || chunks.length === 0) chunks.push(rest);
  return chunks;
}

function statusGlyph(file: DiffFile): string {
  switch (file.status) {
    case 'added':
      return 'A';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'modified':
      return 'M';
    default:
      return '?';
  }
}

function statusLabel(file: DiffFile): string {
  switch (file.status) {
    case 'added':
      return 'added';
    case 'deleted':
      return 'deleted';
    case 'renamed':
      return 'renamed';
    case 'modified':
      return 'modified';
    default:
      return 'changed';
  }
}

interface TreeNode {
  dirs: Map<string, TreeNode>;
  files: DiffFile[];
}

function buildTree(files: DiffFile[]): TreeNode {
  const root: TreeNode = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = cleanLine(file.path)
      .split('/')
      .filter((p) => p.length > 0);
    if (parts.length === 0) {
      root.files.push(file);
      continue;
    }
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let child = node.dirs.get(part);
      if (!child) {
        child = { dirs: new Map(), files: [] };
        node.dirs.set(part, child);
      }
      node = child;
    }
    node.files.push(file);
  }
  return root;
}

function renderTreeLines(
  node: TreeNode,
  prefix: string,
  width: number,
  push: (line: string) => void,
): void {
  const dirs = [...node.dirs.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const files = [...node.files].sort((a, b) => {
    const an = cleanLine(a.path).split('/').pop() ?? a.path;
    const bn = cleanLine(b.path).split('/').pop() ?? b.path;
    return an.localeCompare(bn);
  });
  const entries: Array<
    | { kind: 'dir'; name: string; node: TreeNode }
    | { kind: 'file'; file: DiffFile }
  > = [
    ...dirs.map(([name, child]) => ({ kind: 'dir' as const, name, node: child })),
    ...files.map((file) => ({ kind: 'file' as const, file })),
  ];
  entries.forEach((entry, idx) => {
    const last = idx === entries.length - 1;
    const branch = last ? '└─ ' : '├─ ';
    const childPrefix = prefix + (last ? '   ' : '│  ');
    if (entry.kind === 'dir') {
      push(truncateLine(`${prefix}${branch}${entry.name}/`, width));
      renderTreeLines(entry.node, childPrefix, width, push);
    } else {
      const file = entry.file;
      const base = cleanLine(file.path).split('/').pop() ?? file.path;
      const meta = `  ${statusGlyph(file)}  +${file.additions} -${file.deletions}`;
      const flag = file.binary
        ? '  binary'
        : file.truncated
          ? '  (truncated)'
          : '';
      push(truncateLine(`${prefix}${branch}${base}${meta}${flag}`, width));
    }
  });
}

function cellChunks(
  marker: string,
  text: string,
  innerWidth: number,
  wordWrap: boolean,
): string[] {
  const prefix = `${marker} `;
  if (!wordWrap) {
    return [prefix + truncateLine(text, innerWidth)];
  }
  const chunks = wrapText(text, innerWidth);
  return chunks.map((chunk, idx) => (idx === 0 ? prefix + chunk : `  ${chunk}`));
}

function padTo(line: string, width: number): string {
  if (line.length >= width) return line.slice(0, width);
  return line + ' '.repeat(width - line.length);
}

export function renderDiffLines(
  snapshot: DiffSnapshot,
  options: RenderDiffOptions = {},
): RenderedDiff {
  const width = Math.max(20, Math.floor(options.width ?? DEFAULT_WIDTH));
  const requestedLayout: DiffLayout = options.layout ?? 'auto';
  const actualLayout = resolveLayout(requestedLayout, width);
  const wordWrap = options.wordWrap ?? true;

  const height =
    options.height !== undefined
      ? Math.max(1, Math.floor(options.height))
      : undefined;
  const maxLines =
    options.maxLines !== undefined
      ? Math.max(1, Math.floor(options.maxLines))
      : undefined;
  const capCandidates = [height, maxLines].filter(
    (v): v is number => v !== undefined,
  );
  const effectiveLimit =
    capCandidates.length > 0 ? Math.min(...capCandidates) : DEFAULT_MAX_LINES;

  const stored: string[] = [];
  let total = 0;
  const push = (line: string): void => {
    const clean = rtrim(cleanLine(line));
    total++;
    if (stored.length < effectiveLimit) stored.push(clean);
  };
  const pushWrapped = (text: string, prefix = ''): void => {
    const content = cleanLine(text);
    if (!wordWrap) {
      push(truncateLine(prefix + content, width));
      return;
    }
    const innerWidth = Math.max(1, width - prefix.length);
    const chunks = wrapText(content, innerWidth);
    for (const chunk of chunks) push(prefix + chunk);
  };

  const scopeLabel = snapshot.scope === 'last-turn' ? 'last turn' : snapshot.scope;
  const headerParts = [`Diff · ${scopeLabel}`];
  if (snapshot.scope === 'branch' && snapshot.base) {
    headerParts.push(`base ${snapshot.base}`);
  }
  headerParts.push(actualLayout);
  if (requestedLayout === 'split' && actualLayout === 'unified') {
    headerParts.push(`(split needs ${SPLIT_MIN_WIDTH} cols)`);
  }
  const files = [...snapshot.files].sort((a, b) => a.path.localeCompare(b.path));
  const hasFiles = !snapshot.notRepo && !snapshot.error && files.length > 0;
  if (hasFiles) {
    const adds = files.reduce((n, f) => n + f.additions, 0);
    const dels = files.reduce((n, f) => n + f.deletions, 0);
    headerParts.push(`${files.length} file${files.length === 1 ? '' : 's'}`);
    headerParts.push(`+${adds}`, `-${dels}`);
  }
  if (snapshot.truncated) {
    const extra =
      snapshot.omittedLines && snapshot.omittedLines > 0
        ? `, ${snapshot.omittedLines} lines omitted`
        : '';
    headerParts.push(`(patch truncated${extra})`);
  }
  push(truncateLine(cleanLine(headerParts.join(' · ')), width));

  if (snapshot.error) {
    push('');
    pushWrapped(snapshot.error, 'Error: ');
  } else if (snapshot.notRepo) {
    push('');
    pushWrapped('Not a git repository.');
    pushWrapped('Run /diff inside a git work tree.');
  } else if (files.length === 0) {
    push('');
    const reason =
      snapshot.emptyReason ??
      (snapshot.scope === 'last-turn'
        ? 'No last-turn diff available (no file edits recorded in the previous turn).'
        : snapshot.scope === 'branch'
          ? 'No changes against base.'
          : 'No changes in the working tree.');
    pushWrapped(reason);
  } else {
    push(`Files (${files.length})`);
    renderTreeLines(buildTree(files), '', width, push);
    push('');

    files.forEach((file, fileIdx) => {
      if (fileIdx > 0) push('');
      const path = cleanLine(file.path);
      const stats = file.binary
        ? 'binary'
        : `+${file.additions} -${file.deletions}`;
      const truncated = file.truncated ? '  (truncated)' : '';
      push(
        truncateLine(
          `── ${path}  ${statusLabel(file)}  ${stats}${truncated} ──`,
          width,
        ),
      );
      if (file.note) pushWrapped(file.note, '  note: ');
      if (file.binary) {
        pushWrapped('Binary file — diff not shown.', '  ');
        return;
      }
      for (const hunk of file.hunks) {
        push(truncateLine(cleanLine(hunk.header), width));
        if (actualLayout === 'unified') {
          renderUnifiedHunk(hunk.lines, width, wordWrap, push);
        } else {
          renderSplitHunk(hunk.lines, width, wordWrap, push);
        }
      }
    });
  }

  let truncated = false;
  let omittedLines = 0;
  let lines = stored;
  if (total > effectiveLimit) {
    truncated = true;
    const kept = Math.max(0, effectiveLimit - 1);
    omittedLines = total - kept;
    lines = stored.slice(0, kept);
    const noun = omittedLines === 1 ? 'line' : 'lines';
    lines.push(
      truncateLine(
        `… ${omittedLines} more ${noun} truncated (${kept} of ${total} lines shown)`,
        width,
      ),
    );
  }

  return {
    lines,
    layout: actualLayout,
    requestedLayout,
    truncated,
    omittedLines,
    totalLines: total,
    width,
  };
}

export function renderDiffView(
  snapshot: DiffSnapshot,
  options: RenderDiffOptions = {},
): string {
  return renderDiffLines(snapshot, options).lines.join('\n');
}

function renderUnifiedHunk(
  lines: DiffLine[],
  width: number,
  wordWrap: boolean,
  push: (line: string) => void,
): void {
  const innerWidth = Math.max(1, width - 2);
  for (const line of lines) {
    const marker =
      line.kind === 'add'
        ? '+'
        : line.kind === 'del'
          ? '-'
          : line.kind === 'meta'
            ? '\\'
            : ' ';
    const content = cleanLine(line.text);
    if (!wordWrap) {
      push(truncateLine(`${marker} ${content}`, width));
      continue;
    }
    const chunks = wrapText(content, innerWidth);
    chunks.forEach((chunk, idx) => {
      push(idx === 0 ? `${marker} ${chunk}` : `  ${chunk}`);
    });
  }
}

function renderSplitHunk(
  lines: DiffLine[],
  width: number,
  wordWrap: boolean,
  push: (line: string) => void,
): void {
  const separator = ' │ ';
  const paneWidth = Math.max(8, Math.floor((width - separator.length) / 2));
  const innerWidth = Math.max(1, paneWidth - 2);

  const emitRow = (leftChunks: string[], rightChunks: string[]): void => {
    const rows = Math.max(leftChunks.length, rightChunks.length);
    for (let i = 0; i < rows; i++) {
      const left = leftChunks[i] ?? '  ';
      const right = rightChunks[i] ?? '  ';
      push(`${padTo(left, paneWidth)}${separator}${right}`);
    }
  };

  let pendingDel: DiffLine[] = [];
  let pendingAdd: DiffLine[] = [];
  const flushChange = (): void => {
    const rows = Math.max(pendingDel.length, pendingAdd.length);
    for (let i = 0; i < rows; i++) {
      const del = pendingDel[i];
      const add = pendingAdd[i];
      const leftChunks = del
        ? cellChunks('-', cleanLine(del.text), innerWidth, wordWrap)
        : ['  '];
      const rightChunks = add
        ? cellChunks('+', cleanLine(add.text), innerWidth, wordWrap)
        : ['  '];
      emitRow(leftChunks, rightChunks);
    }
    pendingDel = [];
    pendingAdd = [];
  };

  for (const line of lines) {
    if (line.kind === 'del') {
      pendingDel.push(line);
      continue;
    }
    if (line.kind === 'add') {
      pendingAdd.push(line);
      continue;
    }
    flushChange();
    if (line.kind === 'meta') {
      push(truncateLine(`\\ ${cleanLine(line.text)}`, width));
      continue;
    }
    const content = cleanLine(line.text);
    emitRow(
      cellChunks(' ', content, innerWidth, wordWrap),
      cellChunks(' ', content, innerWidth, wordWrap),
    );
  }
  flushChange();
}
