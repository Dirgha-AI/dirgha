/**
 * Line diff for the inline-chat proposal preview.
 *
 * The editor is never patched from this diff: it only renders the proposal
 * (added/removed/context rows) so the reader can judge it before accepting.
 * Accept writes the proposal text itself over the captured range, so what
 * lands in the document is exactly what was streamed, not a reconstruction
 * from the preview.
 */

export type DiffLineKind = "context" | "added" | "removed";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  /** 1-based line in the original text; null for added rows. */
  oldLine: number | null;
  /** 1-based line in the proposal; null for removed rows. */
  newLine: number | null;
}

export interface LineDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
  /** True when rows were dropped to keep the preview bounded. */
  truncated: boolean;
}

/** Rows kept in the preview; a long proposal stays readable and cheap. */
export const MAX_DIFF_ROWS = 400;

/**
 * LCS cells above which the diff degrades to a whole-block replacement.
 * Bounded work keeps a pathological paste from freezing the renderer.
 */
export const MAX_LCS_CELLS = 250_000;

function splitLines(text: string): string[] {
  // An empty text has no lines; "" would otherwise diff as one empty line.
  return text === "" ? [] : text.split("\n");
}

/**
 * A line diff of `before` → `after`. Common prefix and suffix stay context;
 * the middle is matched by longest common subsequence so a small edit inside
 * a long selection stays small.
 */
export function diffLines(
  before: string,
  after: string,
  maxRows = MAX_DIFF_ROWS,
): LineDiff {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const a = beforeLines.slice(prefix, beforeLines.length - suffix);
  const b = afterLines.slice(prefix, afterLines.length - suffix);

  const ops: DiffLine[] = [];
  if (a.length * b.length > MAX_LCS_CELLS) {
    // Too large to match: show the whole middle as a replacement.
    for (const text of a) ops.push({ kind: "removed", text, oldLine: null, newLine: null });
    for (const text of b) ops.push({ kind: "added", text, oldLine: null, newLine: null });
  } else {
    ops.push(...lcsOps(a, b));
  }

  const rows: DiffLine[] = [];
  let oldNo = 1;
  let newNo = 1;
  for (let index = 0; index < prefix; index += 1) {
    rows.push({
      kind: "context",
      text: beforeLines[index],
      oldLine: oldNo,
      newLine: newNo,
    });
    oldNo += 1;
    newNo += 1;
  }
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === "added") {
      added += 1;
      rows.push({ ...op, oldLine: null, newLine: newNo });
      newNo += 1;
    } else if (op.kind === "removed") {
      removed += 1;
      rows.push({ ...op, oldLine: oldNo, newLine: null });
      oldNo += 1;
    } else {
      rows.push({ ...op, oldLine: oldNo, newLine: newNo });
      oldNo += 1;
      newNo += 1;
    }
  }
  for (let index = suffix; index > 0; index -= 1) {
    rows.push({
      kind: "context",
      text: beforeLines[beforeLines.length - index],
      oldLine: oldNo,
      newLine: newNo,
    });
    oldNo += 1;
    newNo += 1;
  }

  const truncated = rows.length > maxRows;
  return {
    lines: truncated ? rows.slice(0, maxRows) : rows,
    added,
    removed,
    truncated,
  };
}

/** Classic LCS table, reconstructed back-to-front into edit rows. */
function lcsOps(a: string[], b: string[]): DiffLine[] {
  const rows = a.length + 1;
  const columns = b.length + 1;
  const table = new Uint32Array(rows * columns);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * columns + j] =
        a[i] === b[j]
          ? table[(i + 1) * columns + j + 1] + 1
          : Math.max(table[(i + 1) * columns + j], table[i * columns + j + 1]);
    }
  }
  const ops: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: "context", text: a[i], oldLine: null, newLine: null });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * columns + j] >= table[i * columns + j + 1]) {
      ops.push({ kind: "removed", text: a[i], oldLine: null, newLine: null });
      i += 1;
    } else {
      ops.push({ kind: "added", text: b[j], oldLine: null, newLine: null });
      j += 1;
    }
  }
  while (i < a.length) {
    ops.push({ kind: "removed", text: a[i], oldLine: null, newLine: null });
    i += 1;
  }
  while (j < b.length) {
    ops.push({ kind: "added", text: b[j], oldLine: null, newLine: null });
    j += 1;
  }
  return ops;
}

/** Replace `[start, end)` in `document` with `text`. */
export function replaceRange(
  document: string,
  start: number,
  end: number,
  text: string,
): string {
  return document.slice(0, start) + text + document.slice(end);
}
